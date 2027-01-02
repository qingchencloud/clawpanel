//! Windows WSL2 发行版一键配置同步引擎（Rust 桌面端）
//!
//! 特性：
//! - 全程隐藏控制台执行 `wsl.exe`（`CREATE_NO_WINDOW = 0x08000000`）；
//! - 自动识别并无损解码 `wsl.exe --list --verbose` 的 UTF-16LE / UTF-8 输出；
//! - 严格正则校验发行版名（`^[A-Za-z0-9._-]+$`）与 UNC `$HOME` 边界 containment；
//! - Dry-run Diff 预览 + 写入前逐文件 SHA-256 原子快照备份；
//! - 非 Windows 平台优雅降级返回 `{ supported: false }`，且无未用代码警告。

use serde_json::{json, Value};

#[cfg(any(target_os = "windows", test))]
use super::adapters::{plan_app_apply_in, ApplyIntent};
#[cfg(any(target_os = "windows", test))]
use super::catalog::{canonical_app_id, find_catalog_app, resolve_app_paths};
#[cfg(target_os = "windows")]
use super::db::open_default_db;
#[cfg(any(target_os = "windows", test))]
use super::db::{get_app_binding_conn, get_app_preference_conn, get_router_settings_conn};
#[cfg(any(target_os = "windows", test))]
use super::snapshot::{capture_snapshot, unified_diff, write_text_atomic};
#[cfg(any(target_os = "windows", test))]
use rusqlite::Connection;
#[cfg(any(target_os = "windows", test))]
use serde::{Deserialize, Serialize};
#[cfg(any(target_os = "windows", test))]
use std::path::{Component, Path, PathBuf};

#[cfg(any(target_os = "windows", test))]
const DEFAULT_WSL_APPS: &[&str] = &["claude-code", "codex", "gemini-cli", "opencode", "hermes"];
#[cfg(any(target_os = "windows", test))]
const MAX_COPY_BYTES: u64 = 512 * 1024;

#[cfg(any(target_os = "windows", test))]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WslDistroInfo {
    pub name: String,
    pub state: String,
    pub version: String,
    pub is_default: bool,
    pub wsl_unc_prefix: String,
}

#[cfg(any(target_os = "windows", test))]
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WslPlannedFile {
    pub app_id: String,
    pub target_path: String,
    pub exists: bool,
    pub changed: bool,
    #[serde(skip_serializing)]
    pub after: String,
    pub diff: String,
    pub summary: String,
}

#[cfg(any(target_os = "windows", test))]
pub fn validate_wsl_distro_name(name: &str) -> Result<String, String> {
    let trimmed = name.trim();
    if trimmed.is_empty() || trimmed.len() > 64 {
        return Err("WSL 发行版名称不能为空且不超过 64 个字符".into());
    }
    if !trimmed
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
    {
        return Err(format!("WSL 发行版名称包含非法字符: {trimmed}"));
    }
    Ok(trimmed.to_string())
}

#[cfg(any(target_os = "windows", test))]
pub fn decode_wsl_output(bytes: &[u8]) -> String {
    if bytes.is_empty() {
        return String::new();
    }
    let has_utf16_bom = bytes.len() >= 2 && bytes[0] == 0xFF && bytes[1] == 0xFE;
    let odd_null_count = bytes.iter().skip(1).step_by(2).filter(|&&b| b == 0).count();
    let looks_utf16le = has_utf16_bom || (bytes.len() >= 4 && odd_null_count >= bytes.len() / 4);

    if looks_utf16le {
        let slice = if has_utf16_bom { &bytes[2..] } else { bytes };
        let mut units = Vec::with_capacity(slice.len() / 2);
        for &[lo, hi] in slice.as_chunks::<2>().0 {
            units.push(u16::from_le_bytes([lo, hi]));
        }
        String::from_utf16_lossy(&units)
            .replace('\0', "")
            .trim_start_matches('\u{feff}')
            .to_string()
    } else {
        String::from_utf8_lossy(bytes)
            .replace('\0', "")
            .trim_start_matches('\u{feff}')
            .to_string()
    }
}

#[cfg(any(target_os = "windows", test))]
pub fn parse_wsl_list_output(bytes: &[u8]) -> Vec<WslDistroInfo> {
    let text = decode_wsl_output(bytes);
    let mut distros = Vec::new();
    for raw_line in text.lines() {
        let trimmed = raw_line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let upper = trimmed.to_ascii_uppercase();
        if upper.starts_with("NAME") || upper.contains("STATE") && upper.contains("VERSION") {
            continue;
        }
        let is_default = trimmed.starts_with('*');
        let line_body = trimmed.trim_start_matches('*').trim();
        let cols: Vec<&str> = line_body.split_whitespace().collect();
        if cols.is_empty() {
            continue;
        }
        let Ok(name) = validate_wsl_distro_name(cols[0]) else {
            continue;
        };
        let state = cols.get(1).copied().unwrap_or("").to_string();
        let version = cols.get(2).copied().unwrap_or("").to_string();
        distros.push(WslDistroInfo {
            wsl_unc_prefix: format!(r"\\wsl.localhost\{name}"),
            name,
            state,
            version,
            is_default,
        });
    }
    distros
}

#[cfg(any(target_os = "windows", test))]
fn validate_posix_home_rel(home_posix: &str) -> Result<Vec<String>, String> {
    let trimmed = home_posix.trim();
    if trimmed.is_empty() || trimmed.contains('\0') || !trimmed.starts_with('/') {
        return Err(format!("无效的 WSL $HOME 路径: {trimmed}"));
    }
    let mut segs = Vec::new();
    for part in trimmed.split('/') {
        if part.is_empty() || part == "." {
            continue;
        }
        if part == ".." || part.contains('\\') {
            return Err(format!("WSL $HOME 路径包含非法段: {trimmed}"));
        }
        segs.push(part.to_string());
    }
    if segs.is_empty() {
        return Err("不允许将根目录 `/` 直接作为 WSL $HOME".into());
    }
    Ok(segs)
}

#[cfg(any(target_os = "windows", test))]
pub fn build_wsl_unc_home(
    unc_root: &Path,
    distro: &str,
    home_posix: &str,
) -> Result<PathBuf, String> {
    let valid_distro = validate_wsl_distro_name(distro)?;
    let home_segs = validate_posix_home_rel(home_posix)?;
    let mut out = unc_root.join(valid_distro);
    for seg in home_segs {
        out.push(seg);
    }
    Ok(out)
}

#[cfg(any(target_os = "windows", test))]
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

#[cfg(any(target_os = "windows", test))]
pub fn resolve_wsl_unc_target(unc_home: &Path, rel_path: &str) -> Result<PathBuf, String> {
    let trimmed = rel_path.trim().replace('\\', "/");
    if trimmed.is_empty() || trimmed.contains('\0') || trimmed.starts_with('/') {
        return Err(format!("WSL 同步目标相对路径非法: {rel_path}"));
    }
    let mut candidate = unc_home.to_path_buf();
    for seg in trimmed.split('/') {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." {
            return Err(format!("安全拦截：WSL 同步路径禁止 `..` 逃逸 ({rel_path})"));
        }
        candidate.push(seg);
    }
    let lex_home = normalize_lexical(unc_home);
    let lex_target = normalize_lexical(&candidate);
    if !lex_target.starts_with(&lex_home) || lex_target == lex_home {
        return Err("安全拦截：WSL 同步目标超出用户主目录边界".into());
    }
    Ok(candidate)
}

#[cfg(target_os = "windows")]
fn run_wsl_hidden(args: &[&str]) -> Result<Vec<u8>, String> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x08000000;
    let out = std::process::Command::new("wsl.exe")
        .args(args)
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .map_err(|e| format!("调用 wsl.exe 失败: {e}"))?;
    if !out.status.success() {
        let err_msg = decode_wsl_output(&out.stderr);
        return Err(if err_msg.trim().is_empty() {
            format!("wsl.exe 执行失败（退出码 {:?}）", out.status.code())
        } else {
            err_msg.trim().to_string()
        });
    }
    Ok(out.stdout)
}

#[cfg(target_os = "windows")]
fn resolve_distro_unc_home(distro: &str) -> Result<PathBuf, String> {
    let d = validate_wsl_distro_name(distro)?;
    let stdout = run_wsl_hidden(&["-d", &d, "--", "sh", "-lc", "printf %s \"$HOME\""])?;
    let home_posix = decode_wsl_output(&stdout).trim().to_string();
    let unc_localhost = PathBuf::from(r"\\wsl.localhost");
    let primary = build_wsl_unc_home(&unc_localhost, &d, &home_posix)?;
    if primary.exists() {
        return Ok(primary);
    }
    let legacy = build_wsl_unc_home(Path::new(r"\\wsl$"), &d, &home_posix)?;
    if legacy.exists() {
        return Ok(legacy);
    }
    Ok(primary)
}

#[cfg(target_os = "windows")]
fn default_win_home_dir() -> PathBuf {
    if let Ok(up) = std::env::var("USERPROFILE") {
        let t = up.trim();
        if !t.is_empty() {
            return PathBuf::from(t);
        }
    }
    dirs::home_dir().unwrap_or_default()
}

#[cfg(any(target_os = "windows", test))]
fn select_target_app_ids(app_ids: &[String]) -> Vec<String> {
    let mut out = Vec::new();
    let source: Vec<String> = if app_ids.is_empty() {
        DEFAULT_WSL_APPS.iter().map(|s| (*s).to_string()).collect()
    } else {
        app_ids.to_vec()
    };
    for raw in source {
        let id = canonical_app_id(&raw);
        if find_catalog_app(id).is_some() && !out.iter().any(|x| x == id) {
            out.push(id.to_string());
        }
    }
    out
}

#[cfg(any(target_os = "windows", test))]
pub fn plan_wsl_sync_into_home_in(
    conn: &Connection,
    distro: &str,
    unc_home: &Path,
    app_ids: &[String],
    host_home: &Path,
    host_openclaw_dir: &Path,
) -> Result<(Vec<WslPlannedFile>, Vec<String>), String> {
    let _ = validate_wsl_distro_name(distro)?;
    let selected = select_target_app_ids(app_ids);
    let router = get_router_settings_conn(conn)?;
    let unc_openclaw = unc_home.join(".openclaw");
    let lex_home = normalize_lexical(unc_home);

    let mut files = Vec::new();
    let mut warnings = Vec::new();

    for app_id in selected {
        let binding = get_app_binding_conn(conn, &app_id)?;
        let has_binding = binding.as_ref().is_some_and(|b| {
            !b.active_provider_id.trim().is_empty()
                || b.route_mode == "router"
                || b.route_mode == "aggregate"
        });
        if has_binding {
            let b = binding.unwrap();
            if b.route_mode == "router" || b.route_mode == "aggregate" {
                warnings.push(format!(
                    "{app_id} 当前绑定本地路由模式 (127.0.0.1)，WSL2 若非 mirrored 网络建议切为直连渠道或宿主机网关 IP"
                ));
            }
            let intent = ApplyIntent {
                app_id: app_id.clone(),
                route_mode: b.route_mode,
                provider_id: b.active_provider_id,
                model_id: b.active_model_id,
                tier_models: Value::Null,
                failover_chain: None,
                failover_enabled: None,
                official_fallback: None,
            };
            match plan_app_apply_in(conn, &intent, unc_home, &unc_openclaw, Some(router.port)) {
                Ok(plan) => {
                    warnings.extend(plan.warnings);
                    for pf in plan.files {
                        let p = PathBuf::from(&pf.path);
                        let lex_p = normalize_lexical(&p);
                        let Ok(rel_p) = lex_p.strip_prefix(&lex_home) else {
                            return Err(format!(
                                "安全拦截：WSL 计划路径 {} 超出目标用户根目录 {}",
                                pf.path,
                                unc_home.display()
                            ));
                        };
                        let _ = resolve_wsl_unc_target(unc_home, &rel_p.to_string_lossy())?;
                        files.push(WslPlannedFile {
                            app_id: app_id.clone(),
                            target_path: pf.path,
                            exists: pf.exists,
                            changed: pf.changed,
                            after: pf.after,
                            diff: pf.diff,
                            summary: pf.summary,
                        });
                    }
                    continue;
                }
                Err(e) => {
                    warnings.push(format!(
                        "{app_id} 绑定渠道物化失败，回退尝试复制宿主配置: {e}"
                    ));
                }
            }
        }

        // 未在 ClawPanel 绑定渠道时，尝试安全同步宿主已有的主配置与 MCP 配置文件
        let host_pref = get_app_preference_conn(conn, &app_id)?;
        let host_paths =
            resolve_app_paths(&app_id, host_home, host_openclaw_dir, host_pref.as_ref())?;
        let target_paths = resolve_app_paths(&app_id, unc_home, &unc_openclaw, None)?;

        let pairs = [
            (
                host_paths.primary_config,
                target_paths.primary_config,
                "主配置文件",
            ),
            (host_paths.mcp_file, target_paths.mcp_file, "MCP 配置文件"),
        ];
        for (src_opt, dst_opt, label) in pairs {
            let (Some(src), Some(dst)) = (src_opt, dst_opt) else {
                continue;
            };
            if files
                .iter()
                .any(|f: &WslPlannedFile| f.target_path == dst.to_string_lossy())
            {
                continue;
            }
            if !src.is_file() {
                continue;
            }
            let meta = std::fs::metadata(&src).map_err(|e| format!("读取宿主配置大小失败: {e}"))?;
            if meta.len() > MAX_COPY_BYTES {
                warnings.push(format!("{app_id} 的 {label} 超过 512KB 上限，已跳过复制"));
                continue;
            }
            let after =
                std::fs::read_to_string(&src).map_err(|e| format!("读取宿主 {label} 失败: {e}"))?;
            let lex_dst = normalize_lexical(&dst);
            if !lex_dst.starts_with(&lex_home) {
                return Err("安全拦截：WSL 复制路径越界".into());
            }
            let before = if dst.is_file() {
                std::fs::read_to_string(&dst).unwrap_or_default()
            } else {
                String::new()
            };
            let diff = unified_diff(
                dst.file_name().and_then(|s| s.to_str()).unwrap_or("config"),
                &before,
                &after,
            );
            files.push(WslPlannedFile {
                app_id: app_id.clone(),
                target_path: dst.to_string_lossy().into_owned(),
                exists: dst.is_file(),
                changed: before != after,
                after,
                diff,
                summary: format!("从宿主机同步 {app_id} {label} 至 WSL"),
            });
        }
    }

    Ok((files, warnings))
}

pub fn wsl_list_distros() -> Result<Value, String> {
    #[cfg(not(target_os = "windows"))]
    {
        Ok(json!({
            "supported": false,
            "reason": "仅 Windows 环境支持 WSL2 发行版配置同步",
            "distros": [],
        }))
    }
    #[cfg(target_os = "windows")]
    {
        match run_wsl_hidden(&["--list", "--verbose"]) {
            Ok(bytes) => {
                let distros = parse_wsl_list_output(&bytes);
                Ok(json!({
                    "supported": true,
                    "distros": distros,
                }))
            }
            Err(err) => Ok(json!({
                "supported": false,
                "reason": err,
                "distros": [],
            })),
        }
    }
}

pub fn wsl_plan_sync(distro: &str, app_ids: &[String]) -> Result<Value, String> {
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (distro, app_ids);
        Ok(json!({
            "supported": false,
            "distro": "",
            "files": [],
            "warnings": ["当前非 Windows 环境，无法规划 WSL 同步"],
        }))
    }
    #[cfg(target_os = "windows")]
    {
        let d = validate_wsl_distro_name(distro)?;
        let unc_home = resolve_distro_unc_home(&d)?;
        let conn = open_default_db()?;
        let (files, warnings) = plan_wsl_sync_into_home_in(
            &conn,
            &d,
            &unc_home,
            app_ids,
            &default_win_home_dir(),
            &crate::commands::openclaw_dir(),
        )?;
        Ok(json!({
            "supported": true,
            "distro": d,
            "uncHome": unc_home.to_string_lossy(),
            "files": files,
            "warnings": warnings,
        }))
    }
}

pub fn wsl_apply_sync(distro: &str, app_ids: &[String]) -> Result<Value, String> {
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (distro, app_ids);
        Err("当前非 Windows 环境，不支持执行 WSL 同步".into())
    }
    #[cfg(target_os = "windows")]
    {
        let d = validate_wsl_distro_name(distro)?;
        let unc_home = resolve_distro_unc_home(&d)?;
        let conn = open_default_db()?;
        let openclaw_dir = crate::commands::openclaw_dir();
        let (files, warnings) = plan_wsl_sync_into_home_in(
            &conn,
            &d,
            &unc_home,
            app_ids,
            &default_win_home_dir(),
            &openclaw_dir,
        )?;
        let lex_home = normalize_lexical(&unc_home);
        let mut applied_count = 0usize;
        let mut snapshot_ids = Vec::new();
        for f in &files {
            if !f.changed && f.exists {
                continue;
            }
            let target = PathBuf::from(&f.target_path);
            if !normalize_lexical(&target).starts_with(&lex_home) {
                return Err("安全拦截：WSL 写入路径越界".into());
            }
            let snap = capture_snapshot(
                &conn,
                &openclaw_dir,
                &f.app_id,
                &target,
                &format!("wsl:{d}:{}", f.app_id),
            )?;
            snapshot_ids.push(snap.id);
            write_text_atomic(&target, &f.after, true)?;
            applied_count += 1;
        }
        Ok(json!({
            "ok": true,
            "supported": true,
            "distro": d,
            "uncHome": unc_home.to_string_lossy(),
            "appliedCount": applied_count,
            "snapshotIds": snapshot_ids,
            "files": files,
            "warnings": warnings,
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::switch::db::{
        open_db_at, upsert_app_binding_conn, upsert_provider_conn, AppBindingRecord, ProviderRecord,
    };

    #[test]
    fn parses_utf16le_wsl_list_and_blocks_traversal() {
        let sample = "  NAME            STATE           VERSION\r\n* Ubuntu-24.04    Running         2\r\n  Debian          Stopped         2\r\n  ../evil         Running         2\r\n";
        let mut utf16 = vec![0xFFu8, 0xFEu8];
        for unit in sample.encode_utf16() {
            utf16.extend_from_slice(&unit.to_le_bytes());
        }
        let distros = parse_wsl_list_output(&utf16);
        assert_eq!(distros.len(), 2);
        assert_eq!(distros[0].name, "Ubuntu-24.04");
        assert!(distros[0].is_default);
        assert_eq!(distros[0].state, "Running");
        assert_eq!(distros[1].name, "Debian");
        assert!(!distros[1].is_default);

        assert!(validate_wsl_distro_name("Ubuntu-24.04").is_ok());
        assert!(validate_wsl_distro_name("../bad").is_err());
        assert!(validate_wsl_distro_name("bad name").is_err());
        assert!(validate_wsl_distro_name("a/b").is_err());

        let unc_home =
            build_wsl_unc_home(Path::new(r"\\wsl.localhost"), "Ubuntu-24.04", "/home/alice")
                .unwrap();
        assert!(resolve_wsl_unc_target(&unc_home, ".claude/settings.json").is_ok());
        assert!(resolve_wsl_unc_target(&unc_home, "../../etc/passwd").is_err());
        assert!(resolve_wsl_unc_target(&unc_home, "/etc/passwd").is_err());
    }

    #[test]
    fn plans_and_snapshots_wsl_sync_against_isolated_unc_mock_dir() {
        let root = std::env::temp_dir().join(format!(
            "clawpanel-wsl-test-{}",
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(1)
        ));
        let host_home = root.join("win-home");
        let openclaw = host_home.join(".openclaw");
        let unc_home = root.join("wsl-mock").join("home").join("alice");
        std::fs::create_dir_all(&openclaw).unwrap();
        std::fs::create_dir_all(&unc_home).unwrap();

        let conn = open_db_at(&openclaw).unwrap();
        upsert_provider_conn(
            &conn,
            &ProviderRecord {
                id: "prov-wsl".into(),
                name: "WSL Provider".into(),
                protocol: "anthropic-messages".into(),
                base_url: "https://api.example.com".into(),
                api_key: "sk-wsl-secret".into(),
                default_model: "claude-sonnet-4".into(),
                models: vec![json!({ "id": "claude-sonnet-4" })],
                enabled: true,
                ..Default::default()
            },
        )
        .unwrap();
        upsert_app_binding_conn(
            &conn,
            &AppBindingRecord {
                app_id: "claude-code".into(),
                active_provider_id: "prov-wsl".into(),
                active_model_id: "claude-sonnet-4".into(),
                route_mode: "direct".into(),
                ..Default::default()
            },
        )
        .unwrap();

        let (files, _warnings) = plan_wsl_sync_into_home_in(
            &conn,
            "Ubuntu-24.04",
            &unc_home,
            &["claude-code".into()],
            &host_home,
            &openclaw,
        )
        .unwrap();
        assert!(!files.is_empty());
        assert!(files[0].changed);
        assert!(files[0].target_path.contains("settings.json"));

        let snap = capture_snapshot(
            &conn,
            &openclaw,
            &files[0].app_id,
            Path::new(&files[0].target_path),
            "wsl:Ubuntu-24.04:claude-code",
        )
        .unwrap();
        assert_eq!(snap.sha256_before, "ABSENT");
        write_text_atomic(Path::new(&files[0].target_path), &files[0].after, true).unwrap();
        assert!(unc_home.join(".claude").join("settings.json").is_file());

        let _ = std::fs::remove_dir_all(&root);
    }
}
