//! 跨工具 Skills 统一中心仓与安全分发引擎（Rust 桌面端）
//!
//! 中心仓路径：`openclaw_dir()/clawpanel/skills/<slug>/`（单一事实源 SSOT）。
//! 跨平台安全分发策略：
//! - 支持显式 `installMode`（`symlink` | `copy`）：`symlink` 在 Unix 创建符号链接、Windows 优先 NTFS Junction 并按需降级副本；`copy` 强制受控复制并写入 `.clawpanel-managed.json`；
//! - 自导入保护：源路径与中心仓目标规范路径（含符号链接/Junction 解析后）相同时直接就地纳管，绝不误删源目录；
//! - ZIP 安全：校验 25MB 压缩上限 / 50MB 解压总上限（防 Zip-Bomb）、拦截 symlink 条目与路径穿越，根级 `SKILL.md` 使用 Frontmatter 或文件名推导 slug；
//! - GitHub 仓库：自动探测默认分支（`main` -> `master` 回退）、URL 路径编码、500 文件上限、限流明确提示、Frontmatter 描述预览与远端 SHA 更新检测；
//! - Hermes 分类目录扫描：`~/.hermes/skills/<category>/<skill>/SKILL.md`。

use super::catalog::{app_catalog, find_catalog_app, resolve_app_paths};
use super::db::{
    delete_skill_registry_conn, get_meta_json_conn, get_skill_by_slug_conn,
    list_app_preferences_conn, list_skill_registry_conn, set_meta_json_conn, switch_dir_in,
    upsert_skill_registry_conn, AppPreferenceRecord, SkillRegistryRecord,
};
use futures_util::future::join_all;
use rusqlite::Connection;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeSet, HashMap, HashSet};
use std::path::{Path, PathBuf};

const MANAGED_MARKER: &str = ".clawpanel-managed.json";
const META_SKILL_REPOS: &str = "skill_repos";
const META_SKILL_REPO_VERSIONS: &str = "skill_repo_versions";
const MAX_ZIP_COMPRESSED_BYTES: usize = 25 * 1024 * 1024;
const MAX_ZIP_UNCOMPRESSED_BYTES: usize = 50 * 1024 * 1024;
const MAX_ZIP_FILES: usize = 2000;
const MAX_REPO_SKILL_FILES: usize = 500;
const MAX_REPO_SINGLE_FILE_BYTES: usize = 5 * 1024 * 1024;
const MAX_REPO_TOTAL_BYTES: usize = 25 * 1024 * 1024;
const MAX_REPO_TREE_JSON_BYTES: usize = 25 * 1024 * 1024;
const MAX_REPO_PREVIEW_MD_BYTES: usize = 1024 * 1024;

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

pub fn central_skills_dir(openclaw_dir: &Path) -> PathBuf {
    switch_dir_in(openclaw_dir).join("skills")
}

/// 将非法字符序列折叠为单个 `-`，并与 Node 端 `sanitizeSlug` 保持严格一致
pub fn sanitize_slug(raw: &str) -> Result<String, String> {
    let mut out = String::new();
    let mut in_invalid_run = false;
    for c in raw.trim().to_ascii_lowercase().chars() {
        if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
            if in_invalid_run {
                out.push('-');
                in_invalid_run = false;
            }
            out.push(c);
        } else {
            in_invalid_run = true;
        }
    }
    if in_invalid_run {
        out.push('-');
    }
    let trimmed = out.trim_matches('-').to_string();
    if trimmed.is_empty()
        || trimmed.contains("..")
        || trimmed.contains('/')
        || trimmed.contains('\\')
    {
        return Err(format!("无效的 Skill 标识: {raw}"));
    }
    Ok(trimmed)
}

fn normalize_install_mode(raw: Option<&str>, fallback: &str) -> String {
    match raw.unwrap_or("").trim().to_ascii_lowercase().as_str() {
        "copy" => "copy".into(),
        "symlink" | "junction" => "symlink".into(),
        _ => {
            if fallback == "copy" {
                "copy".into()
            } else {
                "symlink".into()
            }
        }
    }
}

fn canonical_dir_key(p: &Path) -> String {
    let resolved = std::fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
    let mut s = resolved.to_string_lossy().replace('\\', "/");
    if let Some(stripped) = s.strip_prefix("//?/") {
        s = stripped.to_string();
    }
    let trimmed = s.trim_end_matches('/');
    if cfg!(windows) {
        trimmed.to_ascii_lowercase()
    } else {
        trimmed.to_string()
    }
}

fn check_same_or_nested_dir(src: &Path, dest: &Path) -> (bool, bool) {
    let sk = canonical_dir_key(src);
    let dk = canonical_dir_key(dest);
    if sk.is_empty() || dk.is_empty() {
        return (false, false);
    }
    if sk == dk {
        return (true, false);
    }
    if sk.starts_with(&format!("{dk}/")) || dk.starts_with(&format!("{sk}/")) {
        return (false, true);
    }
    (false, false)
}

pub fn parse_skill_frontmatter_text(raw: &str, fallback_slug: &str) -> (String, String, bool) {
    let mut name = fallback_slug.to_string();
    let mut desc = String::new();
    let mut has_explicit_name = false;
    let trimmed = raw.trim_start_matches('\u{feff}');
    if let Some(rest) = trimmed.strip_prefix("---") {
        if let Some(end) = rest.find("\n---") {
            let fm = &rest[..end];
            for line in fm.lines() {
                if let Some((k, v)) = line.split_once(':') {
                    let key = k.trim();
                    let val = v.trim().trim_matches('"').trim_matches('\'').to_string();
                    if key == "name" && !val.is_empty() {
                        name = val;
                        has_explicit_name = true;
                    } else if key == "description" && !val.is_empty() {
                        desc = val;
                    }
                }
            }
        }
    }
    if desc.is_empty() {
        for line in trimmed.lines() {
            let l = line.trim();
            if !l.is_empty() && !l.starts_with("---") && !l.starts_with('#') {
                desc = l.chars().take(140).collect();
                break;
            }
        }
    }
    (name, desc, has_explicit_name)
}

/// 从 `SKILL.md` 的 YAML Frontmatter 读取 `name` 与 `description`
pub fn parse_skill_frontmatter(skill_dir: &Path, fallback_slug: &str) -> (String, String) {
    let md_path = skill_dir.join("SKILL.md");
    let raw = std::fs::read_to_string(&md_path).unwrap_or_default();
    let (name, desc, _) = parse_skill_frontmatter_text(&raw, fallback_slug);
    (name, desc)
}

fn copy_dir_recursive_inner(
    src: &Path,
    dst: &Path,
    root_key: &str,
    depth: usize,
    visited: &mut HashSet<String>,
) -> Result<(), String> {
    if depth == 0 {
        return Err(format!("Skill 目录递归深度超限（疑似循环链接）: {}", src.display()));
    }
    std::fs::create_dir_all(dst).map_err(|e| format!("创建目录失败 {}: {e}", dst.display()))?;
    for entry in
        std::fs::read_dir(src).map_err(|e| format!("读取目录失败 {}: {e}", src.display()))?
    {
        let entry = entry.map_err(|e| e.to_string())?;
        let fname = entry.file_name();
        if fname.to_string_lossy() == MANAGED_MARKER {
            continue;
        }
        let from = entry.path();
        let to = dst.join(&fname);
        let meta = std::fs::symlink_metadata(&from).map_err(|e| e.to_string())?;
        if meta.file_type().is_symlink() || is_link_or_reparse(&from) {
            // 仅允许仓库内部有效软链，严禁逃逸出 Skill 根目录或自环
            let resolved = std::fs::canonicalize(&from)
                .map_err(|e| format!("Skill 包含无效符号链接 {}: {e}", from.display()))?;
            let target_key = canonical_dir_key(&resolved);
            let inside = target_key.starts_with(&format!("{root_key}/"));
            if !inside {
                return Err(format!(
                    "Skill 包含逃逸出仓库目录的符号链接，已拒绝复制: {}",
                    from.display()
                ));
            }
            if resolved.is_dir() {
                if !visited.insert(target_key) {
                    return Err(format!("Skill 包含循环目录符号链接: {}", from.display()));
                }
                copy_dir_recursive_inner(&resolved, &to, root_key, depth - 1, visited)?;
            } else if resolved.is_file() {
                std::fs::copy(&resolved, &to)
                    .map_err(|e| format!("复制内部软链文件失败 {}: {e}", to.display()))?;
            }
        } else if meta.file_type().is_dir() {
            let dir_key = canonical_dir_key(&from);
            visited.insert(dir_key);
            copy_dir_recursive_inner(&from, &to, root_key, depth - 1, visited)?;
        } else if meta.file_type().is_file() {
            std::fs::copy(&from, &to).map_err(|e| format!("复制文件失败 {}: {e}", to.display()))?;
        }
    }
    Ok(())
}

fn copy_dir_recursive(src: &Path, dst: &Path) -> Result<(), String> {
    let root_key = canonical_dir_key(src);
    let mut visited = HashSet::new();
    visited.insert(root_key.clone());
    copy_dir_recursive_inner(src, dst, &root_key, 32, &mut visited)
}

/// 先在暂存目录构建完整内容，再借助临时备份完成原子替换，失败回滚旧目录
fn swap_staging_dir_into_dest(staging_dir: &Path, dest: &Path) -> Result<(), String> {
    if let Some(parent) = dest.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("创建目录失败: {e}"))?;
    }
    if std::fs::symlink_metadata(dest).is_err() {
        return std::fs::rename(staging_dir, dest).map_err(|e| format!("写入中心仓目录失败: {e}"));
    }
    let parent = dest
        .parent()
        .ok_or_else(|| "无效的中心仓目标路径".to_string())?;
    let slug_name = dest.file_name().and_then(|s| s.to_str()).unwrap_or("skill");
    let bak_dir = parent.join(format!(
        ".tmp-bak-{slug_name}-{}-{}",
        std::process::id(),
        chrono::Utc::now().timestamp_millis()
    ));
    std::fs::rename(dest, &bak_dir).map_err(|e| format!("备份旧 Skill 目录失败: {e}"))?;
    if let Err(err) = std::fs::rename(staging_dir, dest) {
        let _ = std::fs::rename(&bak_dir, dest);
        return Err(format!("替换中心仓 Skill 目录失败: {err}"));
    }
    let _ = std::fs::remove_dir_all(&bak_dir);
    Ok(())
}

fn is_link_or_reparse(path: &Path) -> bool {
    let Ok(meta) = std::fs::symlink_metadata(path) else {
        return false;
    };
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
        meta.file_type().is_symlink()
            || (meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0
    }
    #[cfg(not(target_os = "windows"))]
    {
        meta.file_type().is_symlink()
    }
}

fn remove_managed_target(dst: &Path) -> Result<bool, String> {
    if std::fs::symlink_metadata(dst).is_err() {
        return Ok(false);
    }
    if is_link_or_reparse(dst) {
        #[cfg(target_os = "windows")]
        {
            std::fs::remove_dir(dst)
                .or_else(|_| std::fs::remove_file(dst))
                .map_err(|e| format!("移除 Skill 联接点失败: {e}"))?;
        }
        #[cfg(not(target_os = "windows"))]
        {
            std::fs::remove_file(dst)
                .or_else(|_| std::fs::remove_dir(dst))
                .map_err(|e| format!("移除 Skill 符号链接失败: {e}"))?;
        }
        return Ok(true);
    }
    if dst.join(MANAGED_MARKER).is_file() {
        std::fs::remove_dir_all(dst).map_err(|e| format!("移除托管 Skill 副本失败: {e}"))?;
        return Ok(true);
    }
    Ok(false)
}

fn same_skill_markdown(dir_a: &Path, dir_b: &Path) -> bool {
    let Ok(a) = std::fs::read(dir_a.join("SKILL.md")) else {
        return false;
    };
    let Ok(b) = std::fs::read(dir_b.join("SKILL.md")) else {
        return false;
    };
    a == b
}

fn is_managed_native_skill(src: &Path, target: &Path, source_url: &str) -> bool {
    if !target.join("SKILL.md").is_file() {
        return false;
    }
    if !source_url.is_empty()
        && canonical_dir_key(target) == canonical_dir_key(Path::new(source_url))
    {
        return true;
    }
    same_skill_markdown(src, target)
}

fn find_hermes_categorized_native_dir(skills_dir: &Path, slug: &str) -> Option<PathBuf> {
    let rd = std::fs::read_dir(skills_dir).ok()?;
    for cat in rd.flatten() {
        let cat_name = cat.file_name().to_string_lossy().to_string();
        if cat_name.starts_with('.') || cat_name == "node_modules" {
            continue;
        }
        let cat_path = cat.path();
        if !cat_path.is_dir() || cat_path.join("SKILL.md").is_file() {
            continue;
        }
        let candidate = cat_path.join(slug);
        if candidate.join("SKILL.md").is_file()
            && !is_link_or_reparse(&candidate)
            && !candidate.join(MANAGED_MARKER).is_file()
        {
            return Some(candidate);
        }
    }
    None
}

fn link_or_copy_skill(
    src: &Path,
    dst: &Path,
    slug: &str,
    preferred_mode: &str,
) -> Result<String, String> {
    if let Some(parent) = dst.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("创建目标 Skills 目录失败: {e}"))?;
    }
    if std::fs::symlink_metadata(dst).is_ok() {
        if is_link_or_reparse(dst) || dst.join(MANAGED_MARKER).is_file() {
            remove_managed_target(dst)?;
        } else {
            return Err(format!(
                "目标目录已存在未纳管的原生 Skill（{}），已跳过以保护原文件",
                dst.display()
            ));
        }
    }

    if preferred_mode != "copy" {
        #[cfg(unix)]
        {
            if std::os::unix::fs::symlink(src, dst).is_ok() {
                return Ok("symlink".into());
            }
        }
        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt;
            let status = std::process::Command::new("cmd")
                .args(["/C", "mklink", "/J"])
                .arg(dst)
                .arg(src)
                .creation_flags(0x08000000)
                .status();
            if status.is_ok_and(|s| s.success()) && dst.exists() {
                return Ok("junction".into());
            }
        }
    }

    copy_dir_recursive(src, dst)?;
    let marker = json!({
        "managedBy": "clawpanel",
        "slug": slug,
        "sourcePath": src.to_string_lossy(),
    });
    std::fs::write(
        dst.join(MANAGED_MARKER),
        serde_json::to_string_pretty(&marker).unwrap_or_default(),
    )
    .map_err(|e| format!("写入 Skill 托管标记失败: {e}"))?;
    Ok("copy".into())
}

fn scan_skill_dir_entries(
    dir: &Path,
    app_id: &str,
    app_name: &str,
    managed_slugs: &BTreeSet<String>,
    seen_discovered: &mut BTreeSet<String>,
    discovered: &mut Vec<Value>,
    category: Option<&str>,
) {
    let Ok(rd) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in rd.flatten() {
        let raw_name = entry.file_name().to_string_lossy().to_string();
        if raw_name.starts_with('.') || raw_name == "node_modules" {
            continue;
        }
        let p = entry.path();
        if !p.is_dir() {
            continue;
        }
        if p.join("SKILL.md").is_file() {
            let Ok(slug) = sanitize_slug(&raw_name) else {
                continue;
            };
            if managed_slugs.contains(&slug) {
                continue;
            }
            let dedup_key = format!("{app_id}:{slug}");
            if !seen_discovered.insert(dedup_key) {
                continue;
            }
            let (name, description) = parse_skill_frontmatter(&p, &slug);
            let mut item = json!({
                "slug": slug,
                "name": name,
                "description": description,
                "sourceAppId": app_id,
                "sourceAppName": app_name,
                "sourcePath": p.to_string_lossy(),
            });
            if let Some(cat) = category {
                item["category"] = json!(cat);
            }
            discovered.push(item);
        } else if category.is_none() && app_id == "hermes" && !is_link_or_reparse(&p) {
            // Hermes 支持按分类组织技能：~/.hermes/skills/<category>/<skill>/SKILL.md
            scan_skill_dir_entries(
                &p,
                app_id,
                app_name,
                managed_slugs,
                seen_discovered,
                discovered,
                Some(&raw_name),
            );
        }
    }
}

pub fn list_skills_overview_in(
    conn: &Connection,
    home_dir: &Path,
    openclaw_dir: &Path,
) -> Result<Value, String> {
    let central = central_skills_dir(openclaw_dir);
    let managed = list_skill_registry_conn(conn)?;
    let managed_slugs: BTreeSet<String> = managed.iter().map(|s| s.slug.clone()).collect();
    let prefs: HashMap<String, AppPreferenceRecord> = list_app_preferences_conn(conn)?
        .into_iter()
        .map(|p| (p.app_id.clone(), p))
        .collect();

    let mut discovered = Vec::new();
    let mut seen_discovered = BTreeSet::new();

    for meta in app_catalog() {
        if !meta.capabilities.skills {
            continue;
        }
        let paths = resolve_app_paths(&meta.id, home_dir, openclaw_dir, prefs.get(&meta.id))?;
        let mut scan_dirs = Vec::new();
        if let Some(d) = paths.skills_dir {
            scan_dirs.push(d);
        }
        scan_dirs.extend(paths.extra_skills_dirs);

        for dir in scan_dirs {
            scan_skill_dir_entries(
                &dir,
                &meta.id,
                &meta.name,
                &managed_slugs,
                &mut seen_discovered,
                &mut discovered,
                None,
            );
        }
    }

    let supported_apps: Vec<Value> = app_catalog()
        .iter()
        .filter(|a| a.capabilities.skills)
        .map(|a| {
            json!({
                "id": a.id,
                "name": a.name,
                "glyph": a.glyph,
            })
        })
        .collect();

    Ok(json!({
        "centralDir": central.to_string_lossy(),
        "skills": managed,
        "discovered": discovered,
        "supportedApps": supported_apps,
    }))
}

#[allow(clippy::too_many_arguments)]
pub fn scan_import_skill_with_options_in(
    conn: &Connection,
    source_path: &Path,
    source_app_id: Option<&str>,
    explicit_slug: Option<&str>,
    source_type: Option<&str>,
    source_url: Option<&str>,
    install_mode: Option<&str>,
    home_dir: &Path,
    openclaw_dir: &Path,
) -> Result<Value, String> {
    if !source_path.is_dir() || !source_path.join("SKILL.md").is_file() {
        return Err(format!(
            "目录不含有效的 SKILL.md: {}",
            source_path.display()
        ));
    }
    let raw_slug = explicit_slug
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| source_path.file_name().and_then(|s| s.to_str()))
        .ok_or_else(|| "无法推断 Skill 目录名".to_string())?;
    let slug = sanitize_slug(raw_slug)?;
    let central = central_skills_dir(openclaw_dir);
    std::fs::create_dir_all(&central).map_err(|e| format!("创建 Skills 中心仓失败: {e}"))?;
    let dest = central.join(&slug);

    // 防止自导入（源目录即中心仓自身或是指向中心仓的链接/联接点）误删源文件
    let (same, nested) = check_same_or_nested_dir(source_path, &dest);
    if nested {
        return Err(format!(
            "源目录与中心仓目标目录存在嵌套包含关系，已取消导入以防损坏: {}",
            source_path.display()
        ));
    }
    let mut copied_new = false;
    if !same {
        let staging = central.join(format!(
            ".tmp-import-{slug}-{}-{}",
            std::process::id(),
            chrono::Utc::now().timestamp_millis()
        ));
        if let Err(err) = copy_dir_recursive(source_path, &staging) {
            let _ = std::fs::remove_dir_all(&staging);
            return Err(err);
        }
        if let Err(err) = swap_staging_dir_into_dest(&staging, &dest) {
            let _ = std::fs::remove_dir_all(&staging);
            return Err(err);
        }
        copied_new = true;
    }

    let existing = get_skill_by_slug_conn(conn, &slug)?;
    let (name, description) = parse_skill_frontmatter(&dest, &slug);
    let prefs: HashMap<String, AppPreferenceRecord> = list_app_preferences_conn(conn)?
        .into_iter()
        .map(|p| (p.app_id.clone(), p))
        .collect();
    let skills_siblings = build_skills_path_to_siblings(&prefs, home_dir, openclaw_dir)?;

    let mut enabled_set: BTreeSet<String> = existing
        .as_ref()
        .map(|e| e.enabled_apps.iter().cloned().collect())
        .unwrap_or_default();
    if let Some(app_id) = source_app_id.map(str::trim).filter(|s| !s.is_empty()) {
        if find_catalog_app(app_id).is_some_and(|a| a.capabilities.skills) {
            if let Ok(paths) = resolve_app_paths(app_id, home_dir, openclaw_dir, prefs.get(app_id)) {
                if let Some(sdir) = paths.skills_dir {
                    let key = canonical_dir_key(&sdir);
                    if let Some(sibs) = skills_siblings.get(&key) {
                        for sib in sibs {
                            enabled_set.insert(sib.clone());
                        }
                    } else {
                        enabled_set.insert(app_id.to_string());
                    }
                } else {
                    enabled_set.insert(app_id.to_string());
                }
            } else {
                enabled_set.insert(app_id.to_string());
            }
        }
    }
    let chosen_mode = if let Some(m) = install_mode.filter(|s| !s.trim().is_empty()) {
        normalize_install_mode(Some(m), "symlink")
    } else {
        normalize_install_mode(
            existing.as_ref().map(|e| e.install_mode.as_str()),
            "symlink",
        )
    };
    let final_enabled: Vec<String> = enabled_set.into_iter().collect();

    let rec = SkillRegistryRecord {
        id: format!("sk-{slug}"),
        slug: slug.clone(),
        name,
        description,
        source_type: source_type
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .or_else(|| existing.as_ref().map(|e| e.source_type.as_str()))
            .unwrap_or("imported")
            .to_string(),
        source_url: source_url
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| source_path.to_string_lossy().into_owned()),
        store_rel_path: format!("skills/{slug}"),
        enabled_apps: final_enabled.clone(),
        install_mode: chosen_mode.clone(),
        updated_at: chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
    };
    upsert_skill_registry_conn(conn, &rec)?;

    if copied_new && !final_enabled.is_empty() {
        return toggle_skill_apps_with_mode_in(
            conn,
            &slug,
            &final_enabled,
            Some(&chosen_mode),
            true,
            home_dir,
            openclaw_dir,
        );
    }
    Ok(json!({ "ok": true, "skill": rec, "warnings": [] }))
}

pub fn scan_import_skill_in(
    conn: &Connection,
    source_path: &Path,
    source_app_id: Option<&str>,
    home_dir: &Path,
    openclaw_dir: &Path,
) -> Result<Value, String> {
    scan_import_skill_with_options_in(
        conn,
        source_path,
        source_app_id,
        None,
        None,
        None,
        None,
        home_dir,
        openclaw_dir,
    )
}

/// 统计物理 `skills_dir` 映射的共享兄弟应用列表（如 `codex` 与 `chatgpt` 共用 `~/.codex/skills`）
fn build_skills_path_to_siblings(
    prefs: &HashMap<String, AppPreferenceRecord>,
    home_dir: &Path,
    openclaw_dir: &Path,
) -> Result<HashMap<String, Vec<String>>, String> {
    let mut map: HashMap<String, Vec<String>> = HashMap::new();
    for meta in app_catalog() {
        if !meta.capabilities.skills {
            continue;
        }
        let paths = resolve_app_paths(&meta.id, home_dir, openclaw_dir, prefs.get(&meta.id))?;
        let Some(sdir) = paths.skills_dir else {
            continue;
        };
        map.entry(canonical_dir_key(&sdir))
            .or_default()
            .push(meta.id.clone());
    }
    Ok(map)
}

pub fn toggle_skill_apps_with_mode_in(
    conn: &Connection,
    slug: &str,
    enabled_apps: &[String],
    install_mode: Option<&str>,
    force_refresh: bool,
    home_dir: &Path,
    openclaw_dir: &Path,
) -> Result<Value, String> {
    let mut rec = get_skill_by_slug_conn(conn, slug)?
        .ok_or_else(|| format!("未在中心仓找到 Skill: {slug}"))?;
    let src = central_skills_dir(openclaw_dir).join(&rec.slug);
    if !src.is_dir() {
        return Err(format!("中心仓目录缺失: {}", src.display()));
    }

    let prefs: HashMap<String, AppPreferenceRecord> = list_app_preferences_conn(conn)?
        .into_iter()
        .map(|p| (p.app_id.clone(), p))
        .collect();
    let skills_siblings = build_skills_path_to_siblings(&prefs, home_dir, openclaw_dir)?;
    let prev_enabled: BTreeSet<String> = rec.enabled_apps.iter().cloned().collect();
    let raw_desired: BTreeSet<String> = enabled_apps
        .iter()
        .map(|s| s.trim().to_string())
        .filter(|s| find_catalog_app(s).is_some_and(|a| a.capabilities.skills))
        .collect();

    let mut warnings = Vec::new();
    // 对共享同一物理 skills_dir 的兄弟应用（如 codex <-> chatgpt）执行对称联动：
    // 任意兄弟被取消且无兄弟被新增时整组停用；否则任一兄弟启用即整组启用
    let mut desired = raw_desired.clone();
    for siblings in skills_siblings.values() {
        if siblings.len() <= 1 {
            continue;
        }
        let any_removed = siblings
            .iter()
            .any(|s| prev_enabled.contains(s) && !raw_desired.contains(s));
        let any_added = siblings
            .iter()
            .any(|s| !prev_enabled.contains(s) && raw_desired.contains(s));
        let any_present = siblings.iter().any(|s| raw_desired.contains(s));
        if any_removed && !any_added {
            let kept_before = any_present;
            for s in siblings {
                desired.remove(s);
            }
            if kept_before {
                warnings.push(format!(
                    "{} 共享同一 Skills 目录，已同步取消分发",
                    siblings.join(" / ")
                ));
            }
        } else if any_present {
            for s in siblings {
                desired.insert(s.clone());
            }
        }
    }

    let prev_mode = normalize_install_mode(Some(&rec.install_mode), "symlink");
    let target_mode = install_mode
        .filter(|s| !s.trim().is_empty())
        .map(|s| normalize_install_mode(Some(s), &prev_mode))
        .unwrap_or_else(|| prev_mode.clone());
    let mode_changed = install_mode.is_some() && target_mode != prev_mode;
    let mut used_mode = target_mode.clone();

    // 针对所有之前启用但现在取消的应用，按物理目标去重后安全清理托管链接/副本
    let mut cleaned_target_keys = HashSet::new();
    for old_app in &rec.enabled_apps {
        if desired.contains(old_app) {
            continue;
        }
        let Ok(paths) = resolve_app_paths(old_app, home_dir, openclaw_dir, prefs.get(old_app))
        else {
            continue;
        };
        let Some(sdir) = paths.skills_dir else {
            continue;
        };
        let target = sdir.join(&rec.slug);
        if !cleaned_target_keys.insert(canonical_dir_key(&target)) {
            continue;
        }
        if target.exists() || is_link_or_reparse(&target) {
            match remove_managed_target(&target) {
                Ok(true) => {}
                Ok(false) => warnings.push(format!(
                    "{old_app} 中的 {} 为非托管原生目录，已保留未删除",
                    rec.slug
                )),
                Err(e) => warnings.push(e),
            }
        } else if old_app == "hermes"
            && find_hermes_categorized_native_dir(&sdir, &rec.slug).is_some()
        {
            warnings.push(format!(
                "{old_app} 中的 {} 为非托管原生目录，已保留未删除",
                rec.slug
            ));
        }
    }

    // 针对本次启用的应用按物理路径去重分发（共享目录仅落地一次，所有兄弟共用结果）
    let mut final_enabled = BTreeSet::new();
    let mut path_outcomes: HashMap<String, Result<String, String>> = HashMap::new();
    for app_id in &desired {
        let paths = resolve_app_paths(app_id, home_dir, openclaw_dir, prefs.get(app_id))?;
        let Some(sdir) = paths.skills_dir else {
            continue;
        };
        let target = sdir.join(&rec.slug);
        let tkey = canonical_dir_key(&target);
        if let Some(prev_res) = path_outcomes.get(&tkey) {
            match prev_res {
                Ok(mode) => {
                    used_mode = mode.clone();
                    final_enabled.insert(app_id.clone());
                }
                Err(_) => {
                    if target.exists() {
                        final_enabled.insert(app_id.clone());
                    }
                }
            }
            continue;
        }

        let exists = std::fs::symlink_metadata(&target).is_ok();
        let is_managed =
            exists && (is_link_or_reparse(&target) || target.join(MANAGED_MARKER).is_file());

        if exists && !is_managed {
            // 已纳管或同源原生目录重新启用时保留原目录，若中心仓内容已变化则发出明确同步提示
            if rec.enabled_apps.iter().any(|a| a == app_id)
                || is_managed_native_skill(&src, &target, &rec.source_url)
            {
                if !same_skill_markdown(&src, &target) {
                    warnings.push(format!(
                        "{app_id} 中的 {} 为非托管原生目录，中心仓更新未覆盖该目录（请手动处理或改为托管模式）",
                        rec.slug
                    ));
                }
                final_enabled.insert(app_id.clone());
                path_outcomes.insert(tkey, Ok(used_mode.clone()));
                continue;
            }
        }
        if !exists
            && app_id == "hermes"
            && find_hermes_categorized_native_dir(&sdir, &rec.slug).is_some()
        {
            if force_refresh {
                warnings.push(format!(
                    "{app_id} 中的 {} 为非托管分类原生目录，中心仓更新未覆盖该目录",
                    rec.slug
                ));
            }
            final_enabled.insert(app_id.clone());
            path_outcomes.insert(tkey, Ok(used_mode.clone()));
            continue;
        }
        if is_managed
            && rec.enabled_apps.iter().any(|a| a == app_id)
            && !force_refresh
            && !mode_changed
        {
            final_enabled.insert(app_id.clone());
            path_outcomes.insert(tkey, Ok(used_mode.clone()));
            continue;
        }

        match link_or_copy_skill(&src, &target, &rec.slug, &target_mode) {
            Ok(mode) => {
                used_mode = mode.clone();
                final_enabled.insert(app_id.clone());
                path_outcomes.insert(tkey, Ok(mode));
            }
            Err(warn) => {
                warnings.push(warn.clone());
                if target.exists() {
                    final_enabled.insert(app_id.clone());
                }
                path_outcomes.insert(tkey, Err(warn));
            }
        }
    }

    rec.enabled_apps = final_enabled.into_iter().collect();
    rec.install_mode = if target_mode == "copy" {
        "copy".into()
    } else {
        used_mode
    };
    rec.updated_at = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    upsert_skill_registry_conn(conn, &rec)?;

    Ok(json!({
        "ok": true,
        "skill": rec,
        "warnings": warnings,
    }))
}

pub fn toggle_skill_apps_in(
    conn: &Connection,
    slug: &str,
    enabled_apps: &[String],
    home_dir: &Path,
    openclaw_dir: &Path,
) -> Result<Value, String> {
    toggle_skill_apps_with_mode_in(
        conn,
        slug,
        enabled_apps,
        None,
        false,
        home_dir,
        openclaw_dir,
    )
}

pub struct CustomSkillInput<'a> {
    pub slug_raw: &'a str,
    pub name: &'a str,
    pub description: &'a str,
    pub content: &'a str,
    pub enabled_apps: &'a [String],
}

pub fn create_custom_skill_in(
    conn: &Connection,
    input: &CustomSkillInput<'_>,
    home_dir: &Path,
    openclaw_dir: &Path,
) -> Result<Value, String> {
    create_custom_skill_with_mode_in(conn, input, None, home_dir, openclaw_dir)
}

pub fn create_custom_skill_with_mode_in(
    conn: &Connection,
    input: &CustomSkillInput<'_>,
    install_mode: Option<&str>,
    home_dir: &Path,
    openclaw_dir: &Path,
) -> Result<Value, String> {
    let slug = sanitize_slug(input.slug_raw)?;
    let title = if input.name.trim().is_empty() {
        slug.clone()
    } else {
        input.name.trim().to_string()
    };
    let central = central_skills_dir(openclaw_dir);
    std::fs::create_dir_all(&central).map_err(|e| format!("创建中心仓目录失败: {e}"))?;
    let dest = central.join(&slug);
    let body = if input.content.trim_start().starts_with("---") {
        input.content.to_string()
    } else {
        format!(
            "---\nname: {title}\ndescription: {}\n---\n\n{}\n",
            input.description.trim(),
            input.content.trim()
        )
    };
    if dest.is_dir() {
        // 已存在中心仓目录时仅原子覆写 SKILL.md，完整保留原有 scripts/ 等附属子目录
        let tmp_md = dest.join(format!(
            ".tmp-SKILL.md.{}.{}",
            std::process::id(),
            chrono::Utc::now().timestamp_millis()
        ));
        std::fs::write(&tmp_md, body.as_bytes())
            .map_err(|e| format!("写入 SKILL.md 临时文件失败: {e}"))?;
        if let Err(err) = std::fs::rename(&tmp_md, dest.join("SKILL.md")) {
            let _ = std::fs::remove_file(&tmp_md);
            return Err(format!("更新 SKILL.md 失败: {err}"));
        }
    } else {
        let staging = central.join(format!(
            ".tmp-custom-{slug}-{}-{}",
            std::process::id(),
            chrono::Utc::now().timestamp_millis()
        ));
        std::fs::create_dir_all(&staging).map_err(|e| format!("创建 Skill 暂存目录失败: {e}"))?;
        if let Err(err) = std::fs::write(staging.join("SKILL.md"), body) {
            let _ = std::fs::remove_dir_all(&staging);
            return Err(format!("写入 SKILL.md 失败: {err}"));
        }
        if let Err(err) = swap_staging_dir_into_dest(&staging, &dest) {
            let _ = std::fs::remove_dir_all(&staging);
            return Err(err);
        }
    }

    let existing = get_skill_by_slug_conn(conn, &slug)?;
    let merged_apps: Vec<String> = if !input.enabled_apps.is_empty() {
        input.enabled_apps.to_vec()
    } else {
        existing
            .as_ref()
            .map(|e| e.enabled_apps.clone())
            .unwrap_or_default()
    };
    let resolved_mode = if let Some(m) = install_mode.filter(|s| !s.trim().is_empty()) {
        normalize_install_mode(Some(m), "symlink")
    } else {
        normalize_install_mode(
            existing.as_ref().map(|e| e.install_mode.as_str()),
            "symlink",
        )
    };

    let rec = SkillRegistryRecord {
        id: format!("sk-{slug}"),
        slug: slug.clone(),
        name: title,
        description: input.description.trim().to_string(),
        source_type: "local".into(),
        source_url: String::new(),
        store_rel_path: format!("skills/{slug}"),
        enabled_apps: merged_apps.clone(),
        install_mode: resolved_mode.clone(),
        updated_at: chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
    };
    upsert_skill_registry_conn(conn, &rec)?;
    if !merged_apps.is_empty() {
        return toggle_skill_apps_with_mode_in(
            conn,
            &slug,
            &merged_apps,
            Some(&resolved_mode),
            true,
            home_dir,
            openclaw_dir,
        );
    }
    Ok(json!({ "ok": true, "skill": rec, "warnings": [] }))
}

fn read_repo_versions_map(conn: &Connection) -> Result<serde_json::Map<String, Value>, String> {
    Ok(get_meta_json_conn(conn, META_SKILL_REPO_VERSIONS)?
        .and_then(|v| v.as_object().cloned())
        .unwrap_or_default())
}

fn write_repo_versions_map(
    conn: &Connection,
    map: &serde_json::Map<String, Value>,
) -> Result<(), String> {
    set_meta_json_conn(conn, META_SKILL_REPO_VERSIONS, &Value::Object(map.clone()))
}

pub fn delete_skill_in(
    conn: &Connection,
    slug: &str,
    home_dir: &Path,
    openclaw_dir: &Path,
) -> Result<Value, String> {
    if let Some(rec) = get_skill_by_slug_conn(conn, slug)? {
        let toggle_res = toggle_skill_apps_in(conn, &rec.slug, &[], home_dir, openclaw_dir)?;
        let warnings = toggle_res
            .get("warnings")
            .cloned()
            .unwrap_or_else(|| json!([]));
        let dir = central_skills_dir(openclaw_dir).join(&rec.slug);
        if dir.is_dir() {
            let _ = std::fs::remove_dir_all(&dir);
        }
        let deleted = delete_skill_registry_conn(conn, &rec.slug)?;
        if let Ok(mut versions) = read_repo_versions_map(conn) {
            if versions.remove(&rec.slug).is_some() {
                let _ = write_repo_versions_map(conn, &versions);
            }
        }
        return Ok(json!({ "ok": true, "deleted": deleted, "warnings": warnings }));
    }
    Ok(json!({ "ok": true, "deleted": false, "warnings": [] }))
}

pub fn list_skills_overview(conn: &Connection) -> Result<Value, String> {
    list_skills_overview_in(conn, &default_home_dir(), &crate::commands::openclaw_dir())
}

pub fn scan_import_skill(
    conn: &Connection,
    source_path: &str,
    source_app_id: Option<&str>,
) -> Result<Value, String> {
    scan_import_skill_in(
        conn,
        Path::new(source_path),
        source_app_id,
        &default_home_dir(),
        &crate::commands::openclaw_dir(),
    )
}

pub fn toggle_skill_apps(
    conn: &Connection,
    slug: &str,
    enabled_apps: &[String],
) -> Result<Value, String> {
    toggle_skill_apps_in(
        conn,
        slug,
        enabled_apps,
        &default_home_dir(),
        &crate::commands::openclaw_dir(),
    )
}

pub async fn install_skill(payload: Value) -> Result<Value, String> {
    let source_type = payload
        .get("sourceType")
        .and_then(Value::as_str)
        .unwrap_or("custom")
        .trim()
        .to_ascii_lowercase();
    let enabled_apps: Vec<String> = payload
        .get("enabledApps")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(|v| v.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default();
    let requested_mode = payload
        .get("installMode")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);

    let openclaw_dir = crate::commands::openclaw_dir();
    let home_dir = default_home_dir();

    if source_type == "skillhub" {
        let raw_slug = payload
            .get("slug")
            .and_then(Value::as_str)
            .ok_or_else(|| "缺少 SkillHub slug".to_string())?;
        let slug = sanitize_slug(raw_slug)?;
        let central = central_skills_dir(&openclaw_dir);
        std::fs::create_dir_all(&central).map_err(|e| format!("创建 Skills 中心仓失败: {e}"))?;
        let installed_path = crate::commands::skillhub::install(&slug, &central).await?;
        let (name, description) = parse_skill_frontmatter(&installed_path, &slug);
        let conn = super::db::open_default_db()?;
        let existing = get_skill_by_slug_conn(&conn, &slug)?;
        let merged_apps = if !enabled_apps.is_empty() {
            enabled_apps
        } else {
            existing
                .as_ref()
                .map(|e| e.enabled_apps.clone())
                .unwrap_or_default()
        };
        let resolved_mode = requested_mode
            .as_deref()
            .map(|m| normalize_install_mode(Some(m), "symlink"))
            .unwrap_or_else(|| {
                normalize_install_mode(
                    existing.as_ref().map(|e| e.install_mode.as_str()),
                    "symlink",
                )
            });

        let rec = SkillRegistryRecord {
            id: format!("sk-{slug}"),
            slug: slug.clone(),
            name,
            description,
            source_type: "skillhub".into(),
            source_url: format!("skillhub://{slug}"),
            store_rel_path: format!("skills/{slug}"),
            enabled_apps: merged_apps.clone(),
            install_mode: resolved_mode.clone(),
            updated_at: chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
        };
        upsert_skill_registry_conn(&conn, &rec)?;
        if !merged_apps.is_empty() {
            return toggle_skill_apps_with_mode_in(
                &conn,
                &slug,
                &merged_apps,
                Some(&resolved_mode),
                true,
                &home_dir,
                &openclaw_dir,
            );
        }
        return Ok(json!({ "ok": true, "skill": rec, "warnings": [] }));
    }

    let conn = super::db::open_default_db()?;
    if source_type == "local" {
        let src = payload
            .get("sourcePath")
            .and_then(Value::as_str)
            .ok_or_else(|| "缺少本地 Skill 目录路径".to_string())?;
        let imported = scan_import_skill_with_options_in(
            &conn,
            Path::new(src),
            None,
            None,
            None,
            None,
            requested_mode.as_deref(),
            &home_dir,
            &openclaw_dir,
        )?;
        let slug = imported["skill"]["slug"].as_str().unwrap_or("");
        if !enabled_apps.is_empty() && !slug.is_empty() {
            return toggle_skill_apps_with_mode_in(
                &conn,
                slug,
                &enabled_apps,
                requested_mode.as_deref(),
                true,
                &home_dir,
                &openclaw_dir,
            );
        }
        return Ok(imported);
    }

    let slug_raw = payload
        .get("slug")
        .or_else(|| payload.get("name"))
        .and_then(Value::as_str)
        .ok_or_else(|| "缺少 Skill 名称或标识".to_string())?;
    let name = payload
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or(slug_raw);
    let desc = payload
        .get("description")
        .and_then(Value::as_str)
        .unwrap_or("");
    let content = payload.get("content").and_then(Value::as_str).unwrap_or("");
    create_custom_skill_with_mode_in(
        &conn,
        &CustomSkillInput {
            slug_raw,
            name,
            description: desc,
            content,
            enabled_apps: &enabled_apps,
        },
        requested_mode.as_deref(),
        &home_dir,
        &openclaw_dir,
    )
}

pub fn delete_skill(conn: &Connection, slug: &str) -> Result<Value, String> {
    delete_skill_in(
        conn,
        slug,
        &default_home_dir(),
        &crate::commands::openclaw_dir(),
    )
}

fn default_skill_repos() -> Value {
    json!([
        {
            "id": "anthropics-skills",
            "name": "Anthropic Official Skills",
            "owner": "anthropics",
            "repo": "skills",
            "branch": "main",
            "subpath": "skills"
        },
        {
            "id": "vercel-agent-skills",
            "name": "Vercel Labs Agent Skills",
            "owner": "vercel-labs",
            "repo": "agent-skills",
            "branch": "main",
            "subpath": "skills"
        },
        {
            "id": "baoyu-skills",
            "name": "Baoyu Skills（中文效率技能集）",
            "owner": "JimLiu",
            "repo": "baoyu-skills",
            "branch": "main",
            "subpath": "skills"
        }
    ])
}

pub fn list_skill_repos(conn: &Connection) -> Result<Value, String> {
    let repos = get_meta_json_conn(conn, META_SKILL_REPOS)?
        .filter(|v| v.as_array().is_some_and(|a| !a.is_empty()))
        .unwrap_or_else(default_skill_repos);
    Ok(json!({ "repos": repos }))
}

pub fn save_skill_repos(conn: &Connection, repos: &Value) -> Result<Value, String> {
    let arr = repos
        .as_array()
        .ok_or_else(|| "仓库列表必须是数组".to_string())?;
    let mut cleaned = Vec::new();
    let mut seen = HashSet::new();
    for item in arr {
        let owner = item
            .get("owner")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim();
        let repo = item
            .get("repo")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim();
        if owner.is_empty() || repo.is_empty() {
            continue;
        }
        let owner = validate_github_owner_or_repo("owner", owner)?;
        let repo = validate_github_owner_or_repo("repo", repo)?;
        let subpath = validate_github_subpath(
            item.get("subpath").and_then(Value::as_str).unwrap_or(""),
        )?;
        // 按 (owner, repo, subpath) 三元组去重，支持同一 Monorepo 配置不同子路径
        let dedup_key = format!(
            "{}/{}#{subpath}",
            owner.to_ascii_lowercase(),
            repo.to_ascii_lowercase()
        );
        if !seen.insert(dedup_key) {
            continue;
        }
        let branch = validate_github_branch(
            item.get("branch")
                .and_then(Value::as_str)
                .unwrap_or(""),
        )?;
        let default_name = if subpath.is_empty() {
            format!("{owner}/{repo}")
        } else {
            format!("{owner}/{repo}/{subpath}")
        };
        let name = item
            .get("name")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or(default_name);
        let default_id = if subpath.is_empty() {
            format!("{owner}-{repo}").to_ascii_lowercase()
        } else {
            let clean_sub: String = subpath
                .chars()
                .map(|c| {
                    if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                        c
                    } else {
                        '-'
                    }
                })
                .collect();
            format!("{owner}-{repo}-{clean_sub}").to_ascii_lowercase()
        };
        let id = item
            .get("id")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| s.to_ascii_lowercase())
            .unwrap_or(default_id);
        cleaned.push(json!({
            "id": id,
            "name": name,
            "owner": owner,
            "repo": repo,
            "branch": branch,
            "subpath": subpath,
        }));
    }
    let val = Value::Array(cleaned);
    set_meta_json_conn(conn, META_SKILL_REPOS, &val)?;
    Ok(json!({ "ok": true, "repos": val }))
}

/// 校验 GitHub owner / repo 参数，严禁 `.`、`..`、控制字符、空白与 URL 分隔符
fn validate_github_owner_or_repo(label: &str, raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > 100
        || trimmed == "."
        || trimmed == ".."
        || trimmed.contains("..")
        || trimmed.chars().any(|c| {
            c.is_control()
                || c.is_whitespace()
                || !matches!(c, 'A'..='Z' | 'a'..='z' | '0'..='9' | '.' | '_' | '-')
        })
    {
        return Err(format!("非法的 GitHub {label} 参数: {raw}"));
    }
    Ok(trimmed.to_string())
}

/// 校验 GitHub 分支参数，严禁 `.`、`..` 段穿越、控制字符与非法查询分隔符
fn validate_github_branch(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.eq_ignore_ascii_case("auto")
        || trimmed.eq_ignore_ascii_case("head")
    {
        return Ok(trimmed.to_string());
    }
    if trimmed.starts_with('/')
        || trimmed.ends_with('/')
        || trimmed.contains("//")
        || trimmed.contains("..")
        || trimmed.contains("@{")
        || trimmed.chars().any(|c| {
            c.is_control()
                || c.is_whitespace()
                || matches!(c, '\\' | '?' | '#' | '%' | ':' | '~' | '^' | '*' | '[')
        })
    {
        return Err(format!("非法的 GitHub branch 参数: {raw}"));
    }
    for seg in trimmed.split('/') {
        if seg.is_empty() || seg == "." || seg == ".." || seg.contains("..") {
            return Err(format!("非法的 GitHub branch 段: {raw}"));
        }
    }
    Ok(trimmed.to_string())
}

/// 校验 GitHub 仓库子路径，防止 `.`、`..`、控制字符与协议分隔符注入
fn validate_github_subpath(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim().trim_matches('/');
    if trimmed.is_empty() {
        return Ok(String::new());
    }
    if trimmed.contains("..")
        || trimmed
            .chars()
            .any(|c| c.is_control() || matches!(c, '\\' | '?' | '#' | '%'))
    {
        return Err(format!("非法的仓库子路径参数: {raw}"));
    }
    for seg in trimmed.split('/') {
        if seg.is_empty() || seg == "." || seg == ".." {
            return Err(format!("非法的仓库子路径段: {raw}"));
        }
    }
    Ok(trimmed.to_string())
}

/// 为 GitHub 仓库 Skill 目录解析跨浏览/安装一致的合法 slug（纯非 ASCII 目录名稳定映射为 `skill-<6位sha256>`）
fn resolve_repo_skill_slug(slug_candidate: &str, dir_path: &str) -> Result<String, String> {
    let clean = slug_candidate.trim();
    if clean.is_empty()
        || clean == "."
        || clean == ".."
        || clean.contains("..")
        || clean.contains('/')
        || clean.contains('\\')
        || clean.chars().any(|c| c.is_control())
    {
        return Err(format!("无效的 Skill 目录标识: {slug_candidate}"));
    }
    if let Ok(slug) = sanitize_slug(clean) {
        return Ok(slug);
    }
    let key = if dir_path.trim().is_empty() {
        clean
    } else {
        dir_path.trim()
    };
    let mut hasher = Sha256::new();
    hasher.update(key.as_bytes());
    let hex = format!("{:x}", hasher.finalize());
    Ok(format!("skill-{}", &hex[..6]))
}

/// 流式读取 HTTP 响应并强制限制字节上限，避免先把超大响应全读入内存再判断
async fn read_reqwest_bytes_limited(
    mut resp: reqwest::Response,
    max_bytes: usize,
    label: &str,
) -> Result<Vec<u8>, String> {
    if let Some(len) = resp.content_length() {
        if len > max_bytes as u64 {
            return Err(format!(
                "{label} 大小 ({len} 字节) 超过安全上限 ({max_bytes} 字节)"
            ));
        }
    }
    let initial_cap = resp
        .content_length()
        .map(|n| (n as usize).min(max_bytes).min(256 * 1024))
        .unwrap_or(0);
    let mut buf = Vec::with_capacity(initial_cap);
    while let Some(chunk) = resp
        .chunk()
        .await
        .map_err(|e| format!("{label} 流式读取失败: {e}"))?
    {
        if buf.len().saturating_add(chunk.len()) > max_bytes {
            return Err(format!(
                "{label} 体积超过安全上限 ({max_bytes} 字节)，已中止读取"
            ));
        }
        buf.extend_from_slice(&chunk);
    }
    Ok(buf)
}

fn encode_url_path(raw: &str) -> String {
    raw.split('/')
        .filter(|s| !s.is_empty())
        .map(|s| urlencoding::encode(s).into_owned())
        .collect::<Vec<_>>()
        .join("/")
}

fn github_token_from_env() -> Option<String> {
    std::env::var("GITHUB_TOKEN")
        .or_else(|_| std::env::var("GH_TOKEN"))
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

fn github_get(client: &reqwest::Client, url: &str) -> reqwest::RequestBuilder {
    let mut req = client
        .get(url)
        .header("user-agent", "ClawPanel-SwitchHub")
        .header("accept", "application/vnd.github+json");
    if let Some(tok) = github_token_from_env() {
        req = req.bearer_auth(tok);
    }
    req
}

fn format_github_error(status: u16, headers: &reqwest::header::HeaderMap, body: &str) -> String {
    let remaining = headers
        .get("x-ratelimit-remaining")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    let is_rate_limited = status == 429
        || (status == 403
            && (remaining == "0" || body.to_ascii_lowercase().contains("rate limit")));
    if is_rate_limited {
        let reset_ts = headers
            .get("x-ratelimit-reset")
            .and_then(|v| v.to_str().ok())
            .and_then(|s| s.parse::<i64>().ok())
            .unwrap_or(0);
        let hint = if reset_ts > 0 {
            let now = chrono::Utc::now().timestamp();
            let mins = ((reset_ts - now).max(60) + 59) / 60;
            format!("约 {mins} 分钟后重置")
        } else {
            "请稍后重试".into()
        };
        return format!(
            "GitHub API 触发速率限制 (HTTP {status}，{hint})；可配置环境变量 GITHUB_TOKEN 提升配额"
        );
    }
    let preview: String = body.chars().take(200).collect();
    format!("GitHub API 返回 HTTP {status}: {preview}")
}

/// 自动探测仓库默认分支并拉取递归树（空分支或 `main` 404 时查询 `/repos` 并按 `main` -> `master` 回退）
async fn resolve_github_branch_and_tree(
    client: &reqwest::Client,
    owner: &str,
    repo: &str,
    requested_branch: &str,
) -> Result<(String, Value), String> {
    let owner = validate_github_owner_or_repo("owner", owner)?;
    let repo = validate_github_owner_or_repo("repo", repo)?;
    let req_br = validate_github_branch(requested_branch)?;
    let enc_owner = urlencoding::encode(&owner).into_owned();
    let enc_repo = urlencoding::encode(&repo).into_owned();

    let fetch_tree = |br: String| {
        let enc_owner = enc_owner.clone();
        let enc_repo = enc_repo.clone();
        async move {
            let clean_br = validate_github_branch(&br)?;
            let url = format!(
                "https://api.github.com/repos/{enc_owner}/{enc_repo}/git/trees/{}?recursive=1",
                encode_url_path(&clean_br)
            );
            let resp = github_get(client, &url)
                .send()
                .await
                .map_err(|e| format!("访问 GitHub 仓库失败: {e}"))?;
            let status = resp.status().as_u16();
            let headers = resp.headers().clone();
            let bytes = read_reqwest_bytes_limited(resp, MAX_REPO_TREE_JSON_BYTES, "GitHub 仓库索引").await?;
            let text = String::from_utf8_lossy(&bytes).into_owned();
            Ok::<_, String>((status, headers, text))
        }
    };

    let detect_default = || async {
        let meta_url = format!("https://api.github.com/repos/{enc_owner}/{enc_repo}");
        if let Ok(resp) = github_get(client, &meta_url).send().await {
            let status = resp.status().as_u16();
            let headers = resp.headers().clone();
            let bytes = read_reqwest_bytes_limited(resp, 1024 * 1024, "GitHub 仓库元数据")
                .await
                .unwrap_or_default();
            let text = String::from_utf8_lossy(&bytes).into_owned();
            if status < 400 {
                if let Ok(doc) = serde_json::from_str::<Value>(&text) {
                    if let Some(def) = doc
                        .get("default_branch")
                        .and_then(Value::as_str)
                        .and_then(|s| validate_github_branch(s).ok())
                        .filter(|s| !s.is_empty())
                    {
                        return Ok(Some(def));
                    }
                }
            } else if status == 403 || status == 429 {
                return Err(format_github_error(status, &headers, &text));
            }
        }
        Ok(None)
    };

    let mut candidates: Vec<String> = Vec::new();
    if req_br.is_empty()
        || req_br.eq_ignore_ascii_case("auto")
        || req_br.eq_ignore_ascii_case("head")
    {
        if let Some(def) = detect_default().await? {
            candidates.push(def);
        }
        for fb in ["main", "master"] {
            if !candidates.iter().any(|c| c == fb) {
                candidates.push(fb.into());
            }
        }
    } else {
        candidates.push(req_br.to_string());
    }

    let (mut last_status, mut last_headers, mut last_text) =
        fetch_tree(candidates[0].clone()).await?;
    if last_status < 400 {
        let doc: Value =
            serde_json::from_str(&last_text).map_err(|e| format!("解析仓库目录失败: {e}"))?;
        return Ok((candidates[0].clone(), doc));
    }

    if last_status == 404 && req_br.eq_ignore_ascii_case("main") {
        let mut fallbacks = Vec::new();
        if let Some(def) = detect_default().await? {
            if !candidates.contains(&def) {
                fallbacks.push(def);
            }
        }
        if !candidates.iter().any(|c| c == "master") && !fallbacks.iter().any(|c| c == "master") {
            fallbacks.push("master".into());
        }
        for fb in fallbacks {
            let (st, hd, txt) = fetch_tree(fb.clone()).await?;
            if st < 400 {
                let doc: Value =
                    serde_json::from_str(&txt).map_err(|e| format!("解析仓库目录失败: {e}"))?;
                return Ok((fb, doc));
            }
            last_status = st;
            last_headers = hd;
            last_text = txt;
        }
    } else if last_status == 404 && candidates.len() > 1 {
        for fb in &candidates[1..] {
            let (st, hd, txt) = fetch_tree(fb.clone()).await?;
            if st < 400 {
                let doc: Value =
                    serde_json::from_str(&txt).map_err(|e| format!("解析仓库目录失败: {e}"))?;
                return Ok((fb.clone(), doc));
            }
            last_status = st;
            last_headers = hd;
            last_text = txt;
        }
    }

    Err(format_github_error(last_status, &last_headers, &last_text))
}

/// 浏览 GitHub 仓库中所有包含 `SKILL.md` 的技能目录（遵循全局出站代理）
pub async fn browse_skill_repo(
    owner: &str,
    repo: &str,
    branch: &str,
    subpath: &str,
) -> Result<Value, String> {
    let owner = validate_github_owner_or_repo("owner", owner)?;
    let repo = validate_github_owner_or_repo("repo", repo)?;
    let branch = validate_github_branch(branch)?;
    let sub = validate_github_subpath(subpath)?;
    let client = {
        let conn = super::db::open_default_db()?;
        super::db::build_http_client_with_proxy(&conn, 25)?
    };
    let (resolved_branch, doc) =
        resolve_github_branch_and_tree(&client, &owner, &repo, &branch).await?;
    let tree_truncated = doc
        .get("truncated")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let tree = doc
        .get("tree")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();

    let (installed_slugs, versions) = {
        let conn = super::db::open_default_db()?;
        let installed: HashSet<String> = list_skill_registry_conn(&conn)?
            .into_iter()
            .map(|r| r.slug)
            .collect();
        let ver = read_repo_versions_map(&conn)?;
        (installed, ver)
    };

    let mut dir_sha_map: HashMap<String, String> = HashMap::new();
    let mut md_entries: Vec<&Value> = Vec::new();
    for entry in &tree {
        let path = entry.get("path").and_then(Value::as_str).unwrap_or("");
        match entry.get("type").and_then(Value::as_str) {
            Some("tree") => {
                if let Some(sha) = entry.get("sha").and_then(Value::as_str) {
                    dir_sha_map.insert(path.to_string(), sha.to_string());
                }
            }
            Some("blob") => {
                if !(path == "SKILL.md" || path.ends_with("/SKILL.md")) {
                    continue;
                }
                if !sub.is_empty()
                    && !path.starts_with(&format!("{sub}/"))
                    && path != format!("{sub}/SKILL.md")
                {
                    continue;
                }
                md_entries.push(entry);
            }
            _ => {}
        }
    }

    // 浅层优先排序，跳过外层技能内部模板自带的嵌套 SKILL.md
    md_entries.sort_by(|a, b| {
        let pa = a.get("path").and_then(Value::as_str).unwrap_or("");
        let pb = b.get("path").and_then(Value::as_str).unwrap_or("");
        pa.split('/')
            .count()
            .cmp(&pb.split('/').count())
            .then_with(|| pa.cmp(pb))
    });

    let mut accepted_dirs: Vec<String> = Vec::new();
    let mut skills: Vec<Value> = Vec::new();
    for entry in md_entries {
        let path = entry.get("path").and_then(Value::as_str).unwrap_or("");
        let dir = path.strip_suffix("/SKILL.md").unwrap_or("");
        if accepted_dirs
            .iter()
            .any(|p| !p.is_empty() && dir.starts_with(&format!("{p}/")))
        {
            continue;
        }
        accepted_dirs.push(dir.to_string());
        let slug_candidate = dir
            .rsplit('/')
            .next()
            .filter(|s| !s.is_empty())
            .unwrap_or(&repo);
        let Ok(slug) = resolve_repo_skill_slug(slug_candidate, dir) else {
            continue;
        };
        let md_sha = entry.get("sha").and_then(Value::as_str).unwrap_or("");
        let remote_sha = dir_sha_map.get(dir).map(String::as_str).unwrap_or(md_sha);
        let saved_ver = versions.get(&slug);
        let is_installed = installed_slugs.contains(&slug);
        let installed_sha = saved_ver
            .and_then(|v| {
                v.get("dirSha")
                    .or_else(|| v.get("skillMdSha"))
                    .and_then(Value::as_str)
            })
            .unwrap_or("");
        let same_repo = saved_ver.is_some_and(|v| {
            v.get("owner").and_then(Value::as_str) == Some(owner.as_str())
                && v.get("repo").and_then(Value::as_str) == Some(repo.as_str())
        });
        let has_update = is_installed
            && same_repo
            && !installed_sha.is_empty()
            && !remote_sha.is_empty()
            && installed_sha != remote_sha;

        skills.push(json!({
            "slug": slug,
            "name": slug_candidate,
            "description": "",
            "skillDir": dir,
            "skillMdPath": path,
            "owner": owner,
            "repo": repo,
            "branch": resolved_branch,
            "remoteSha": remote_sha,
            "skillMdSha": md_sha,
            "installedSha": installed_sha,
            "installed": is_installed,
            "hasUpdate": has_update,
        }));
    }

    // 并发拉取 SKILL.md 描述预览（上限 30 项，分批并发 8，失败不影响列表返回）
    let enc_owner = urlencoding::encode(&owner);
    let enc_repo = urlencoding::encode(&repo);
    let enc_branch = encode_url_path(&resolved_branch);
    let preview_count = skills.len().min(30);
    for chunk_start in (0..preview_count).step_by(8) {
        let chunk_end = (chunk_start + 8).min(preview_count);
        let tasks = (chunk_start..chunk_end).map(|idx| {
            let client = client.clone();
            let md_path = skills[idx]["skillMdPath"]
                .as_str()
                .unwrap_or("")
                .to_string();
            let fallback_name = skills[idx]["name"].as_str().unwrap_or("").to_string();
            let url = format!(
                "https://raw.githubusercontent.com/{enc_owner}/{enc_repo}/{enc_branch}/{}",
                encode_url_path(&md_path)
            );
            async move {
                let Ok(resp) = client
                    .get(&url)
                    .header("user-agent", "ClawPanel-SwitchHub")
                    .timeout(std::time::Duration::from_secs(8))
                    .send()
                    .await
                else {
                    return (idx, None);
                };
                if !resp.status().is_success() {
                    return (idx, None);
                }
                let Ok(bytes) =
                    read_reqwest_bytes_limited(resp, MAX_REPO_PREVIEW_MD_BYTES, "SKILL.md 预览")
                        .await
                else {
                    return (idx, None);
                };
                let text = String::from_utf8_lossy(&bytes);
                let (name, desc, _) = parse_skill_frontmatter_text(&text, &fallback_name);
                (idx, Some((name, desc)))
            }
        });
        for (idx, info) in join_all(tasks).await {
            if let Some((name, desc)) = info {
                skills[idx]["name"] = json!(name);
                skills[idx]["description"] = json!(desc);
            }
        }
    }

    skills.sort_by(|a, b| {
        a["slug"]
            .as_str()
            .unwrap_or("")
            .cmp(b["slug"].as_str().unwrap_or(""))
    });
    Ok(json!({
        "owner": owner,
        "repo": repo,
        "branch": resolved_branch,
        "truncated": tree_truncated,
        "count": skills.len(),
        "skills": skills,
    }))
}

pub async fn install_repo_skill(
    owner: &str,
    repo: &str,
    branch: &str,
    skill_dir: &str,
    enabled_apps: &[String],
) -> Result<Value, String> {
    install_repo_skill_with_mode(owner, repo, branch, skill_dir, enabled_apps, None).await
}

/// 从 GitHub 仓库一键下载指定 Skill 目录至暂存目录后原子落地中心仓并保留已启用应用
pub async fn install_repo_skill_with_mode(
    owner: &str,
    repo: &str,
    branch: &str,
    skill_dir: &str,
    enabled_apps: &[String],
    install_mode: Option<&str>,
) -> Result<Value, String> {
    let owner = validate_github_owner_or_repo("owner", owner)?;
    let repo = validate_github_owner_or_repo("repo", repo)?;
    let branch = validate_github_branch(branch)?;
    let dir_clean = validate_github_subpath(skill_dir)?;
    let slug_raw = dir_clean
        .rsplit('/')
        .next()
        .filter(|s| !s.is_empty())
        .unwrap_or(&repo);
    let slug = resolve_repo_skill_slug(slug_raw, &dir_clean)?;

    let client = {
        let conn = super::db::open_default_db()?;
        super::db::build_http_client_with_proxy(&conn, 30)?
    };
    let (resolved_branch, doc) =
        resolve_github_branch_and_tree(&client, &owner, &repo, &branch).await?;
    let tree_truncated = doc
        .get("truncated")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let prefix = if dir_clean.is_empty() {
        String::new()
    } else {
        format!("{dir_clean}/")
    };

    let mut dir_sha = String::new();
    let mut skill_md_sha = String::new();
    let mut files: Vec<(String, String)> = Vec::new();
    if let Some(tree) = doc.get("tree").and_then(Value::as_array) {
        for entry in tree {
            let p = entry.get("path").and_then(Value::as_str).unwrap_or("");
            if entry.get("type").and_then(Value::as_str) == Some("tree") && p == dir_clean {
                dir_sha = entry
                    .get("sha")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                continue;
            }
            if entry.get("type").and_then(Value::as_str) != Some("blob") {
                continue;
            }
            let rel = if prefix.is_empty() {
                p
            } else if let Some(r) = p.strip_prefix(&prefix) {
                r
            } else {
                continue;
            };
            if rel.is_empty() || rel.contains("..") || rel.starts_with('/') {
                continue;
            }
            if rel == "SKILL.md" {
                skill_md_sha = entry
                    .get("sha")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
            }
            files.push((p.to_string(), rel.to_string()));
        }
    }
    if files.is_empty() {
        return Err("目标 Skill 目录中未找到可下载文件".into());
    }

    // 确保 SKILL.md 始终排在首位，防止大目录截断漏掉主文件
    files.sort_by(|a, b| match (a.1 == "SKILL.md", b.1 == "SKILL.md") {
        (true, false) => std::cmp::Ordering::Less,
        (false, true) => std::cmp::Ordering::Greater,
        _ => a.1.cmp(&b.1),
    });
    let truncated = tree_truncated || files.len() > MAX_REPO_SKILL_FILES;
    files.truncate(MAX_REPO_SKILL_FILES);

    let openclaw_dir = crate::commands::openclaw_dir();
    let home_dir = default_home_dir();
    let central = central_skills_dir(&openclaw_dir);
    std::fs::create_dir_all(&central).map_err(|e| format!("创建中心仓目录失败: {e}"))?;
    let dest_root = central.join(&slug);
    let staging = central.join(format!(
        ".tmp-repo-{slug}-{}-{}",
        std::process::id(),
        chrono::Utc::now().timestamp_millis()
    ));
    std::fs::create_dir_all(&staging).map_err(|e| format!("创建 Skill 暂存目录失败: {e}"))?;

    let enc_owner = urlencoding::encode(&owner);
    let enc_repo = urlencoding::encode(&repo);
    let enc_branch = encode_url_path(&resolved_branch);

    let dl_res: Result<(), String> = (|| async {
        let mut total_downloaded: usize = 0;
        for (repo_path, rel) in &files {
            let raw_url = format!(
                "https://raw.githubusercontent.com/{enc_owner}/{enc_repo}/{enc_branch}/{}",
                encode_url_path(repo_path)
            );
            let r = client
                .get(&raw_url)
                .header("user-agent", "ClawPanel-SwitchHub")
                .send()
                .await
                .map_err(|e| format!("下载 {rel} 失败: {e}"))?;
            if !r.status().is_success() {
                return Err(format!("下载 {rel} 返回 HTTP {}", r.status().as_u16()));
            }
            let remaining_total = MAX_REPO_TOTAL_BYTES.saturating_sub(total_downloaded);
            if remaining_total == 0 {
                return Err("仓库 Skill 总下载体积超过 25MB 安全上限".into());
            }
            let file_cap = MAX_REPO_SINGLE_FILE_BYTES.min(remaining_total);
            let bytes =
                read_reqwest_bytes_limited(r, file_cap, &format!("仓库文件 {rel}")).await?;
            total_downloaded = total_downloaded.saturating_add(bytes.len());
            let out_path = staging.join(rel);
            if !out_path.starts_with(&staging) {
                return Err(format!("仓库文件包含非法路径: {rel}"));
            }
            if let Some(parent) = out_path.parent() {
                std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
            }
            std::fs::write(&out_path, &bytes).map_err(|e| e.to_string())?;
        }
        Ok(())
    })()
    .await;

    if let Err(err) = dl_res {
        let _ = std::fs::remove_dir_all(&staging);
        return Err(err);
    }
    if let Err(err) = swap_staging_dir_into_dest(&staging, &dest_root) {
        let _ = std::fs::remove_dir_all(&staging);
        return Err(err);
    }

    let conn = super::db::open_default_db()?;
    let existing = get_skill_by_slug_conn(&conn, &slug)?;
    let merged_apps: Vec<String> = if !enabled_apps.is_empty() {
        enabled_apps.to_vec()
    } else {
        existing
            .as_ref()
            .map(|e| e.enabled_apps.clone())
            .unwrap_or_default()
    };
    let resolved_mode = if let Some(m) = install_mode.filter(|s| !s.trim().is_empty()) {
        normalize_install_mode(Some(m), "symlink")
    } else {
        normalize_install_mode(
            existing.as_ref().map(|e| e.install_mode.as_str()),
            "symlink",
        )
    };

    let (name, description) = parse_skill_frontmatter(&dest_root, &slug);
    let rec = SkillRegistryRecord {
        id: format!("sk-{slug}"),
        slug: slug.clone(),
        name,
        description,
        source_type: "github".into(),
        source_url: format!("https://github.com/{owner}/{repo}/tree/{resolved_branch}/{dir_clean}"),
        store_rel_path: format!("skills/{slug}"),
        enabled_apps: merged_apps.clone(),
        install_mode: resolved_mode.clone(),
        updated_at: chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
    };
    upsert_skill_registry_conn(&conn, &rec)?;

    if let Ok(mut versions) = read_repo_versions_map(&conn) {
        let effective_dir_sha = if dir_sha.is_empty() {
            skill_md_sha.clone()
        } else {
            dir_sha
        };
        versions.insert(
            slug.clone(),
            json!({
                "owner": owner,
                "repo": repo,
                "branch": resolved_branch,
                "skillDir": dir_clean,
                "dirSha": effective_dir_sha,
                "skillMdSha": skill_md_sha,
                "updatedAt": rec.updated_at,
            }),
        );
        let _ = write_repo_versions_map(&conn, &versions);
    }

    if !merged_apps.is_empty() {
        let mut res = toggle_skill_apps_with_mode_in(
            &conn,
            &slug,
            &merged_apps,
            Some(&resolved_mode),
            true,
            &home_dir,
            &openclaw_dir,
        )?;
        res["filesCount"] = json!(files.len());
        res["branch"] = json!(resolved_branch);
        res["truncated"] = json!(truncated);
        return Ok(res);
    }
    Ok(json!({
        "ok": true,
        "skill": rec,
        "filesCount": files.len(),
        "branch": resolved_branch,
        "truncated": truncated,
        "warnings": [],
    }))
}

/// 批量检查已安装 GitHub Skills 是否存在远端更新
#[allow(dead_code)]
pub async fn check_skill_updates(conn: &Connection) -> Result<Value, String> {
    let versions = read_repo_versions_map(conn)?;
    let skills: Vec<SkillRegistryRecord> = list_skill_registry_conn(conn)?
        .into_iter()
        .filter(|s| s.source_type == "github" && versions.contains_key(&s.slug))
        .collect();
    let client = super::db::build_http_client_with_proxy(conn, 25)?;

    struct RepoGroupItem {
        slug: String,
        owner: String,
        repo: String,
        branch: String,
        skill_dir: String,
        local_sha: String,
    }
    let mut by_repo: HashMap<String, Vec<RepoGroupItem>> = HashMap::new();
    for sk in skills {
        let Some(v) = versions.get(&sk.slug) else {
            continue;
        };
        let owner = v
            .get("owner")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let repo = v
            .get("repo")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let branch = v
            .get("branch")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let skill_dir = v
            .get("skillDir")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let local_sha = v
            .get("dirSha")
            .or_else(|| v.get("skillMdSha"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        if owner.is_empty() || repo.is_empty() {
            continue;
        }
        let key = format!("{owner}/{repo}@{branch}");
        by_repo.entry(key).or_default().push(RepoGroupItem {
            slug: sk.slug,
            owner,
            repo,
            branch,
            skill_dir,
            local_sha,
        });
    }

    let mut updates = Vec::new();
    for items in by_repo.into_values() {
        let first = &items[0];
        match resolve_github_branch_and_tree(&client, &first.owner, &first.repo, &first.branch)
            .await
        {
            Ok((branch, doc)) => {
                let tree = doc
                    .get("tree")
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default();
                for item in items {
                    let dir_clean = item.skill_dir.trim_matches('/');
                    let md_path = if dir_clean.is_empty() {
                        "SKILL.md".to_string()
                    } else {
                        format!("{dir_clean}/SKILL.md")
                    };
                    let dir_sha = if dir_clean.is_empty() {
                        None
                    } else {
                        tree.iter().find_map(|e| {
                            (e.get("type").and_then(Value::as_str) == Some("tree")
                                && e.get("path").and_then(Value::as_str) == Some(dir_clean))
                            .then(|| e.get("sha").and_then(Value::as_str))
                            .flatten()
                        })
                    };
                    let md_sha = tree.iter().find_map(|e| {
                        (e.get("type").and_then(Value::as_str) == Some("blob")
                            && e.get("path").and_then(Value::as_str) == Some(md_path.as_str()))
                        .then(|| e.get("sha").and_then(Value::as_str))
                        .flatten()
                    });
                    let remote_sha = dir_sha.or(md_sha).unwrap_or("");
                    let has_update = !item.local_sha.is_empty()
                        && !remote_sha.is_empty()
                        && item.local_sha != remote_sha;
                    updates.push(json!({
                        "slug": item.slug,
                        "owner": item.owner,
                        "repo": item.repo,
                        "branch": branch,
                        "localSha": item.local_sha,
                        "remoteSha": remote_sha,
                        "hasUpdate": has_update,
                    }));
                }
            }
            Err(err) => {
                for item in items {
                    updates.push(json!({
                        "slug": item.slug,
                        "owner": item.owner,
                        "repo": item.repo,
                        "branch": item.branch,
                        "hasUpdate": false,
                        "error": err,
                    }));
                }
            }
        }
    }

    Ok(json!({ "ok": true, "updates": updates }))
}

fn resolve_zip_skill_slug(skill_dir: &Path, tmp_dir: &Path, fallback_slug: &str) -> String {
    if skill_dir != tmp_dir {
        if let Some(dir_name) = skill_dir.file_name().and_then(|s| s.to_str()) {
            if let Ok(slug) = sanitize_slug(dir_name) {
                return slug;
            }
        }
    }
    if let Ok(raw_md) = std::fs::read_to_string(skill_dir.join("SKILL.md")) {
        let (fm_name, _, has_explicit) = parse_skill_frontmatter_text(&raw_md, fallback_slug);
        if has_explicit {
            if let Ok(slug) = sanitize_slug(&fm_name) {
                return slug;
            }
        }
    }
    sanitize_slug(fallback_slug).unwrap_or_else(|_| "zip-skill".into())
}

/// 从本地 `.zip` 压缩包（base64）安全导入 Skill（防 Zip-Slip 路径穿越、symlink 条目与 Zip-Bomb 50MB 上限）
pub fn install_zip_skills_in(
    conn: &Connection,
    filename: &str,
    zip_base64: &str,
    enabled_apps: &[String],
    home_dir: &Path,
    openclaw_dir: &Path,
) -> Result<Value, String> {
    install_zip_skills_with_mode_in(
        conn,
        filename,
        zip_base64,
        enabled_apps,
        None,
        home_dir,
        openclaw_dir,
    )
}

pub fn install_zip_skills_with_mode_in(
    conn: &Connection,
    filename: &str,
    zip_base64: &str,
    enabled_apps: &[String],
    install_mode: Option<&str>,
    home_dir: &Path,
    openclaw_dir: &Path,
) -> Result<Value, String> {
    use base64::Engine as _;
    use std::io::Read as _;

    let raw_b64 = zip_base64
        .split_once(',')
        .map(|(_, r)| r)
        .unwrap_or(zip_base64)
        .trim();
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(raw_b64)
        .map_err(|e| format!("ZIP Base64 解码失败: {e}"))?;
    if bytes.is_empty() {
        return Err("ZIP 内容为空".into());
    }
    if bytes.len() > MAX_ZIP_COMPRESSED_BYTES {
        return Err("ZIP 技能包超过 25MB 安全上限".into());
    }

    let tmp_dir = std::env::temp_dir().join(format!(
        "clawpanel-skill-zip-{}-{}",
        std::process::id(),
        chrono::Utc::now().timestamp_millis()
    ));
    std::fs::create_dir_all(&tmp_dir).map_err(|e| e.to_string())?;

    let extract_res: Result<(), String> = (|| {
        let mut archive = zip::ZipArchive::new(std::io::Cursor::new(bytes))
            .map_err(|e| format!("无效的 ZIP 压缩包: {e}"))?;
        if archive.len() > MAX_ZIP_FILES {
            return Err(format!("ZIP 文件数量超过 {MAX_ZIP_FILES} 安全上限"));
        }
        let mut total_uncompressed: usize = 0;

        for i in 0..archive.len() {
            let entry = archive.by_index(i).map_err(|e| e.to_string())?;
            if entry.is_symlink()
                || entry
                    .unix_mode()
                    .is_some_and(|m| (m & 0o170000) == 0o120000)
            {
                return Err("ZIP 包含符号链接条目，已拒绝导入".into());
            }
            let Some(rel_path) = entry.enclosed_name().map(|p| p.to_path_buf()) else {
                return Err("ZIP 包含非法路径穿越条目，已拒绝导入".into());
            };
            let out_path = tmp_dir.join(&rel_path);
            if entry.is_dir() {
                std::fs::create_dir_all(&out_path).map_err(|e| e.to_string())?;
            } else {
                let remaining = MAX_ZIP_UNCOMPRESSED_BYTES.saturating_sub(total_uncompressed);
                if entry.size() > remaining as u64 {
                    return Err("ZIP 解压后总大小超过 50MB 安全上限（疑似 Zip-Bomb）".into());
                }
                if let Some(p) = out_path.parent() {
                    std::fs::create_dir_all(p).map_err(|e| e.to_string())?;
                }
                let mut limited = entry.take((remaining + 1) as u64);
                let mut buf = Vec::new();
                limited.read_to_end(&mut buf).map_err(|e| e.to_string())?;
                if buf.len() > remaining {
                    return Err("ZIP 解压后总大小超过 50MB 安全上限（疑似 Zip-Bomb）".into());
                }
                total_uncompressed += buf.len();
                std::fs::write(&out_path, buf).map_err(|e| e.to_string())?;
            }
        }
        Ok(())
    })();

    if let Err(err) = extract_res {
        let _ = std::fs::remove_dir_all(&tmp_dir);
        return Err(err);
    }

    // 递归查找所有包含 SKILL.md 的目录（不跟随符号链接）
    let mut skill_dirs = Vec::new();
    fn find_skill_dirs(dir: &Path, depth: usize, out: &mut Vec<PathBuf>) {
        if depth == 0 {
            return;
        }
        if dir.join("SKILL.md").is_file() {
            out.push(dir.to_path_buf());
            return;
        }
        if let Ok(rd) = std::fs::read_dir(dir) {
            for e in rd.flatten() {
                let p = e.path();
                let is_real_dir = std::fs::symlink_metadata(&p)
                    .is_ok_and(|m| m.file_type().is_dir() && !is_link_or_reparse(&p));
                if is_real_dir && !e.file_name().to_string_lossy().starts_with("__MACOSX") {
                    find_skill_dirs(&p, depth - 1, out);
                }
            }
        }
    }
    find_skill_dirs(&tmp_dir, 4, &mut skill_dirs);
    if skill_dirs.is_empty() {
        let _ = std::fs::remove_dir_all(&tmp_dir);
        return Err("压缩包中未发现包含 SKILL.md 的有效技能目录".into());
    }

    let fallback_slug = Path::new(filename)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("zip-skill");
    let zip_source_url = format!(
        "zip://{}",
        Path::new(filename)
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("skill.zip")
    );
    let mut installed = Vec::new();
    for sdir in skill_dirs {
        let desired_slug = resolve_zip_skill_slug(&sdir, &tmp_dir, fallback_slug);
        let res = match scan_import_skill_with_options_in(
            conn,
            &sdir,
            None,
            Some(&desired_slug),
            None,
            Some(&zip_source_url),
            install_mode,
            home_dir,
            openclaw_dir,
        ) {
            Ok(v) => v,
            Err(err) => {
                let _ = std::fs::remove_dir_all(&tmp_dir);
                return Err(err);
            }
        };
        let slug = res["skill"]["slug"].as_str().unwrap_or("").to_string();
        if !enabled_apps.is_empty() && !slug.is_empty() {
            let mut merged: BTreeSet<String> = res["skill"]["enabledApps"]
                .as_array()
                .map(|arr| {
                    arr.iter()
                        .filter_map(|v| v.as_str().map(str::to_string))
                        .collect()
                })
                .unwrap_or_default();
            for a in enabled_apps {
                merged.insert(a.clone());
            }
            let merged_vec: Vec<String> = merged.into_iter().collect();
            let toggled = toggle_skill_apps_with_mode_in(
                conn,
                &slug,
                &merged_vec,
                install_mode,
                true,
                home_dir,
                openclaw_dir,
            )?;
            installed.push(toggled["skill"].clone());
        } else {
            installed.push(res["skill"].clone());
        }
    }
    let _ = std::fs::remove_dir_all(&tmp_dir);
    Ok(json!({
        "ok": true,
        "count": installed.len(),
        "skills": installed,
    }))
}

pub fn install_zip_skills(
    conn: &Connection,
    filename: &str,
    zip_base64: &str,
    enabled_apps: &[String],
) -> Result<Value, String> {
    install_zip_skills_in(
        conn,
        filename,
        zip_base64,
        enabled_apps,
        &default_home_dir(),
        &crate::commands::openclaw_dir(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::Engine as _;
    use std::io::Write as _;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "clawpanel-skills-test-{tag}-{}-{}",
            std::process::id(),
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn zip_root_slug_self_import_native_reenable_and_hermes_categories() {
        let home = temp_dir("skills");
        let openclaw = home.join(".openclaw");
        std::fs::create_dir_all(&openclaw).unwrap();
        let conn = super::super::db::open_db_at(&openclaw).unwrap();

        // 1. 根级 SKILL.md ZIP 必须使用 Frontmatter name，绝不是 clawpanel-skill-zip-...
        let mut cursor = std::io::Cursor::new(Vec::new());
        {
            let mut zw = zip::ZipWriter::new(&mut cursor);
            let opts = zip::write::SimpleFileOptions::default();
            zw.start_file("SKILL.md", opts).unwrap();
            zw.write_all(b"---\nname: Root Clean Skill\ndescription: Clean zip\n---\n\nBody\n")
                .unwrap();
            zw.finish().unwrap();
        }
        let b64 = base64::engine::general_purpose::STANDARD.encode(cursor.into_inner());
        let zres =
            install_zip_skills_in(&conn, "random-name.zip", &b64, &[], &home, &openclaw).unwrap();
        assert_eq!(zres["skills"][0]["slug"], "root-clean-skill");

        // 2. 自导入中心仓目录绝不能删除源目录
        let central_skill = central_skills_dir(&openclaw).join("root-clean-skill");
        assert!(central_skill.join("SKILL.md").is_file());
        scan_import_skill_in(&conn, &central_skill, None, &home, &openclaw).unwrap();
        assert!(central_skill.join("SKILL.md").is_file());

        // 3. Hermes 分类子目录 ~/.hermes/skills/<category>/<skill>/SKILL.md 扫描 + 原生目录安全开关往返
        let hermes_cat_skill = home
            .join(".hermes")
            .join("skills")
            .join("coding")
            .join("hermes-helper");
        std::fs::create_dir_all(&hermes_cat_skill).unwrap();
        std::fs::write(
            hermes_cat_skill.join("SKILL.md"),
            "---\nname: Hermes Helper\ndescription: Cat skill\n---\n\nHi\n",
        )
        .unwrap();
        let overview = list_skills_overview_in(&conn, &home, &openclaw).unwrap();
        let found = overview["discovered"]
            .as_array()
            .unwrap()
            .iter()
            .find(|x| x["slug"] == "hermes-helper")
            .unwrap();
        assert_eq!(found["sourceAppId"], "hermes");
        assert_eq!(found["category"], "coding");

        // 原生技能：纳管 Antigravity 原生目录 -> 关闭保留目录 -> 重新开启无报错
        let ag_native = home.join(".agents").join("skills").join("native-one");
        std::fs::create_dir_all(&ag_native).unwrap();
        std::fs::write(
            ag_native.join("SKILL.md"),
            "---\nname: Native One\n---\n\nKeep me\n",
        )
        .unwrap();
        scan_import_skill_in(&conn, &ag_native, Some("antigravity"), &home, &openclaw).unwrap();
        let off = toggle_skill_apps_in(&conn, "native-one", &[], &home, &openclaw).unwrap();
        assert!(ag_native.join("SKILL.md").is_file());
        assert!(!off["warnings"].as_array().unwrap().is_empty());
        let on = toggle_skill_apps_in(
            &conn,
            "native-one",
            &["antigravity".into()],
            &home,
            &openclaw,
        )
        .unwrap();
        assert!(on["warnings"].as_array().unwrap().is_empty());
        assert_eq!(on["skill"]["enabledApps"][0], "antigravity");

        // 4. ZIP symlink 拒绝与 Zip-Bomb 50MB 上限拒绝
        let mut sym_cur = std::io::Cursor::new(Vec::new());
        {
            let mut zw = zip::ZipWriter::new(&mut sym_cur);
            let opts = zip::write::SimpleFileOptions::default();
            zw.add_symlink("bad-link", "/etc/passwd", opts).unwrap();
            zw.finish().unwrap();
        }
        let sym_b64 = base64::engine::general_purpose::STANDARD.encode(sym_cur.into_inner());
        let sym_err =
            install_zip_skills_in(&conn, "bad.zip", &sym_b64, &[], &home, &openclaw).unwrap_err();
        assert!(sym_err.contains("符号链接"), "unexpected error: {sym_err}");

        let mut bomb_cur = std::io::Cursor::new(Vec::new());
        {
            let mut zw = zip::ZipWriter::new(&mut bomb_cur);
            let opts = zip::write::SimpleFileOptions::default()
                .compression_method(zip::CompressionMethod::Deflated);
            zw.start_file("bomb/SKILL.md", opts).unwrap();
            let chunk = vec![b'A'; 1024 * 1024];
            for _ in 0..55 {
                zw.write_all(&chunk).unwrap();
            }
            zw.finish().unwrap();
        }
        let bomb_b64 = base64::engine::general_purpose::STANDARD.encode(bomb_cur.into_inner());
        let bomb_err =
            install_zip_skills_in(&conn, "bomb.zip", &bomb_b64, &[], &home, &openclaw).unwrap_err();
        assert!(bomb_err.contains("50MB"), "unexpected error: {bomb_err}");

        // 5. GitHub 路径穿越拦截 + 中文目录名一致性 + custom 保留附属子目录 + 共享技能目录联动
        assert!(validate_github_branch("../../../../evil/repo/git/trees/main").is_err());
        assert!(validate_github_owner_or_repo("owner", "../evil").is_err());
        assert!(validate_github_owner_or_repo("repo", "foo/bar").is_err());
        let zh_slug = resolve_repo_skill_slug("代码审查", "skills/代码审查").unwrap();
        assert!(zh_slug.starts_with("skill-"));
        assert_eq!(
            zh_slug,
            resolve_repo_skill_slug("代码审查", "skills/代码审查").unwrap()
        );

        // create_custom_skill 仅覆写 SKILL.md，绝不误删 scripts/ 子目录
        create_custom_skill_in(
            &conn,
            &CustomSkillInput {
                slug_raw: "with-scripts",
                name: "With Scripts",
                description: "v1",
                content: "v1 body",
                enabled_apps: &[],
            },
            &home,
            &openclaw,
        )
        .unwrap();
        let script_dir = central_skills_dir(&openclaw)
            .join("with-scripts")
            .join("scripts");
        std::fs::create_dir_all(&script_dir).unwrap();
        std::fs::write(script_dir.join("run.sh"), "echo ok\n").unwrap();
        create_custom_skill_in(
            &conn,
            &CustomSkillInput {
                slug_raw: "with-scripts",
                name: "With Scripts",
                description: "v2",
                content: "v2 body",
                enabled_apps: &[],
            },
            &home,
            &openclaw,
        )
        .unwrap();
        assert!(script_dir.join("run.sh").is_file());

        // 共享 ~/.codex/skills：codex 与 chatgpt 联动启停
        let shared_toggled = toggle_skill_apps_in(
            &conn,
            "with-scripts",
            &["codex".into()],
            &home,
            &openclaw,
        )
        .unwrap();
        let enabled_arr = shared_toggled["skill"]["enabledApps"].as_array().unwrap();
        assert!(enabled_arr.iter().any(|v| v == "codex"));
        assert!(enabled_arr.iter().any(|v| v == "chatgpt"));
        let shared_off = toggle_skill_apps_in(
            &conn,
            "with-scripts",
            &["chatgpt".into()],
            &home,
            &openclaw,
        )
        .unwrap();
        assert!(shared_off["skill"]["enabledApps"]
            .as_array()
            .unwrap()
            .is_empty());
        assert!(!home
            .join(".codex")
            .join("skills")
            .join("with-scripts")
            .exists());

        let _ = std::fs::remove_dir_all(&home);
    }
}
