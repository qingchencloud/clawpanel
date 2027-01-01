//! 跨工具 Skills 统一中心仓与安全分发引擎（Rust 桌面端）
//!
//! 中心仓路径：`openclaw_dir()/clawpanel/skills/<slug>/`（单一事实源 SSOT）。
//! 跨平台安全分发策略：
//! - macOS / Linux：目录符号链接（`symlink`）；
//! - Windows：优先尝试 NTFS 目录联接点（无需管理员/开发者模式权限），失败时自动降级为受控目录复制并写入 `.clawpanel-managed.json`；
//! - 取消启用时：严格校验目标仅为托管链接或携带 `.clawpanel-managed.json` 标记的副本，绝不误删用户原生手写技能！

use super::catalog::{app_catalog, find_catalog_app, resolve_app_paths};
use super::db::{
    delete_skill_registry_conn, get_skill_by_slug_conn, list_app_preferences_conn,
    list_skill_registry_conn, switch_dir_in, upsert_skill_registry_conn, AppPreferenceRecord,
    SkillRegistryRecord,
};
use rusqlite::Connection;
use serde_json::{json, Value};
use std::collections::{BTreeSet, HashMap};
use std::path::{Path, PathBuf};

const MANAGED_MARKER: &str = ".clawpanel-managed.json";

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

pub fn sanitize_slug(raw: &str) -> Result<String, String> {
    let cleaned: String = raw
        .trim()
        .to_ascii_lowercase()
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '-'
            }
        })
        .collect();
    let trimmed = cleaned.trim_matches('-').to_string();
    if trimmed.is_empty()
        || trimmed.contains("..")
        || trimmed.contains('/')
        || trimmed.contains('\\')
    {
        return Err(format!("无效的 Skill 标识: {raw}"));
    }
    Ok(trimmed)
}

/// 从 `SKILL.md` 的 YAML Frontmatter 读取 `name` 与 `description`
pub fn parse_skill_frontmatter(skill_dir: &Path, fallback_slug: &str) -> (String, String) {
    let md_path = skill_dir.join("SKILL.md");
    let raw = std::fs::read_to_string(&md_path).unwrap_or_default();
    let mut name = fallback_slug.to_string();
    let mut desc = String::new();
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
    (name, desc)
}

fn copy_dir_recursive(src: &Path, dst: &Path) -> Result<(), String> {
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
        if meta.file_type().is_dir() {
            copy_dir_recursive(&from, &to)?;
        } else if meta.file_type().is_file() {
            std::fs::copy(&from, &to).map_err(|e| format!("复制文件失败 {}: {e}", to.display()))?;
        }
    }
    Ok(())
}

fn is_link_or_reparse(path: &Path) -> bool {
    let Ok(meta) = std::fs::symlink_metadata(path) else {
        return false;
    };
    if meta.file_type().is_symlink() {
        return true;
    }
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
        if (meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
            return true;
        }
    }
    false
}

fn link_or_copy_skill(src: &Path, dst: &Path, slug: &str) -> Result<String, String> {
    if let Some(parent) = dst.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("创建目标 Skills 目录失败: {e}"))?;
    }
    // 已存在时先确认安全状态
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

    #[cfg(unix)]
    {
        if std::os::unix::fs::symlink(src, dst).is_ok() {
            return Ok("symlink".into());
        }
    }
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        // 优先使用 NTFS Junction（无需管理员权限）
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

    // 降级为受控目录复制 + 托管标记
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

fn remove_managed_target(dst: &Path) -> Result<bool, String> {
    if std::fs::symlink_metadata(dst).is_err() {
        return Ok(false);
    }
    if is_link_or_reparse(dst) {
        // 符号链接 / Junction 只能移除链接本身，绝不递归删除中心仓源文件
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
            let Ok(rd) = std::fs::read_dir(&dir) else {
                continue;
            };
            for entry in rd.flatten() {
                let p = entry.path();
                if !p.is_dir() {
                    continue;
                }
                if !p.join("SKILL.md").is_file() {
                    continue;
                }
                let raw_name = entry.file_name().to_string_lossy().to_string();
                let Ok(slug) = sanitize_slug(&raw_name) else {
                    continue;
                };
                if managed_slugs.contains(&slug) {
                    continue;
                }
                let dedup_key = format!("{}:{slug}", meta.id);
                if !seen_discovered.insert(dedup_key) {
                    continue;
                }
                let (name, description) = parse_skill_frontmatter(&p, &slug);
                discovered.push(json!({
                    "slug": slug,
                    "name": name,
                    "description": description,
                    "sourceAppId": meta.id,
                    "sourceAppName": meta.name,
                    "sourcePath": p.to_string_lossy(),
                }));
            }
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

pub fn scan_import_skill_in(
    conn: &Connection,
    source_path: &Path,
    source_app_id: Option<&str>,
    home_dir: &Path,
    openclaw_dir: &Path,
) -> Result<Value, String> {
    if !source_path.is_dir() || !source_path.join("SKILL.md").is_file() {
        return Err(format!(
            "目录不含有效的 SKILL.md: {}",
            source_path.display()
        ));
    }
    let raw_slug = source_path
        .file_name()
        .and_then(|s| s.to_str())
        .ok_or_else(|| "无法推断 Skill 目录名".to_string())?;
    let slug = sanitize_slug(raw_slug)?;
    let central = central_skills_dir(openclaw_dir);
    let dest = central.join(&slug);
    if dest.exists() {
        std::fs::remove_dir_all(&dest).map_err(|e| format!("清理旧中心仓 Skill 失败: {e}"))?;
    }
    copy_dir_recursive(source_path, &dest)?;
    let (name, description) = parse_skill_frontmatter(&dest, &slug);

    let mut enabled = Vec::new();
    if let Some(app_id) = source_app_id.map(str::trim).filter(|s| !s.is_empty()) {
        if find_catalog_app(app_id).is_some_and(|a| a.capabilities.skills) {
            enabled.push(app_id.to_string());
        }
    }
    let rec = SkillRegistryRecord {
        id: format!("sk-{slug}"),
        slug: slug.clone(),
        name,
        description,
        source_type: "imported".into(),
        source_url: source_path.to_string_lossy().into_owned(),
        store_rel_path: format!("skills/{slug}"),
        enabled_apps: enabled,
        install_mode: "symlink".into(),
        updated_at: chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
    };
    upsert_skill_registry_conn(conn, &rec)?;
    let _ = home_dir;
    Ok(json!({ "ok": true, "skill": rec }))
}

pub fn toggle_skill_apps_in(
    conn: &Connection,
    slug: &str,
    enabled_apps: &[String],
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
    let desired: BTreeSet<String> = enabled_apps
        .iter()
        .map(|s| s.trim().to_string())
        .filter(|s| find_catalog_app(s).is_some_and(|a| a.capabilities.skills))
        .collect();

    let mut warnings = Vec::new();
    let mut used_mode = rec.install_mode.clone();

    // 针对所有之前启用但现在取消的应用，安全清理托管链接/副本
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
        if target.exists() || is_link_or_reparse(&target) {
            match remove_managed_target(&target) {
                Ok(true) => {}
                Ok(false) => warnings.push(format!(
                    "{old_app} 中的 {} 为非托管原生目录，已保留未删除",
                    rec.slug
                )),
                Err(e) => warnings.push(e),
            }
        }
    }

    // 针对本次启用的应用分发链接或托管副本
    let mut final_enabled = BTreeSet::new();
    for app_id in &desired {
        let paths = resolve_app_paths(app_id, home_dir, openclaw_dir, prefs.get(app_id))?;
        let Some(sdir) = paths.skills_dir else {
            continue;
        };
        let target = sdir.join(&rec.slug);
        // 若目标已存在且原本就已归属（例如刚从该工具导入的原生目录），直接视为已启用并跳过覆盖
        if rec.enabled_apps.iter().any(|a| a == app_id) && target.exists() {
            final_enabled.insert(app_id.clone());
            continue;
        }
        match link_or_copy_skill(&src, &target, &rec.slug) {
            Ok(mode) => {
                used_mode = mode;
                final_enabled.insert(app_id.clone());
            }
            Err(warn) => {
                warnings.push(warn);
                if target.exists() {
                    final_enabled.insert(app_id.clone());
                }
            }
        }
    }

    rec.enabled_apps = final_enabled.into_iter().collect();
    rec.install_mode = used_mode;
    rec.updated_at = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    upsert_skill_registry_conn(conn, &rec)?;

    Ok(json!({
        "ok": true,
        "skill": rec,
        "warnings": warnings,
    }))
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
    let slug = sanitize_slug(input.slug_raw)?;
    let title = if input.name.trim().is_empty() {
        slug.clone()
    } else {
        input.name.trim().to_string()
    };
    let dest = central_skills_dir(openclaw_dir).join(&slug);
    std::fs::create_dir_all(&dest).map_err(|e| format!("创建 Skill 目录失败: {e}"))?;
    let body = if input.content.trim_start().starts_with("---") {
        input.content.to_string()
    } else {
        format!(
            "---\nname: {title}\ndescription: {}\n---\n\n{}\n",
            input.description.trim(),
            input.content.trim()
        )
    };
    std::fs::write(dest.join("SKILL.md"), body).map_err(|e| format!("写入 SKILL.md 失败: {e}"))?;

    let rec = SkillRegistryRecord {
        id: format!("sk-{slug}"),
        slug: slug.clone(),
        name: title,
        description: input.description.trim().to_string(),
        source_type: "local".into(),
        source_url: String::new(),
        store_rel_path: format!("skills/{slug}"),
        enabled_apps: Vec::new(),
        install_mode: "symlink".into(),
        updated_at: chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
    };
    upsert_skill_registry_conn(conn, &rec)?;
    if !input.enabled_apps.is_empty() {
        return toggle_skill_apps_in(conn, &slug, input.enabled_apps, home_dir, openclaw_dir);
    }
    Ok(json!({ "ok": true, "skill": rec, "warnings": [] }))
}

pub fn delete_skill_in(
    conn: &Connection,
    slug: &str,
    home_dir: &Path,
    openclaw_dir: &Path,
) -> Result<Value, String> {
    if let Some(rec) = get_skill_by_slug_conn(conn, slug)? {
        let _ = toggle_skill_apps_in(conn, &rec.slug, &[], home_dir, openclaw_dir);
        let dir = central_skills_dir(openclaw_dir).join(&rec.slug);
        if dir.is_dir() {
            let _ = std::fs::remove_dir_all(&dir);
        }
        let deleted = delete_skill_registry_conn(conn, &rec.slug)?;
        return Ok(json!({ "ok": true, "deleted": deleted }));
    }
    Ok(json!({ "ok": true, "deleted": false }))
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
        let rec = SkillRegistryRecord {
            id: format!("sk-{slug}"),
            slug: slug.clone(),
            name,
            description,
            source_type: "skillhub".into(),
            source_url: format!("skillhub://{slug}"),
            store_rel_path: format!("skills/{slug}"),
            enabled_apps: Vec::new(),
            install_mode: "symlink".into(),
            updated_at: chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
        };
        upsert_skill_registry_conn(&conn, &rec)?;
        if !enabled_apps.is_empty() {
            return toggle_skill_apps_in(&conn, &slug, &enabled_apps, &home_dir, &openclaw_dir);
        }
        return Ok(json!({ "ok": true, "skill": rec, "warnings": [] }));
    }

    let conn = super::db::open_default_db()?;
    if source_type == "local" {
        let src = payload
            .get("sourcePath")
            .and_then(Value::as_str)
            .ok_or_else(|| "缺少本地 Skill 目录路径".to_string())?;
        let imported = scan_import_skill_in(&conn, Path::new(src), None, &home_dir, &openclaw_dir)?;
        let slug = imported["skill"]["slug"].as_str().unwrap_or("");
        if !enabled_apps.is_empty() && !slug.is_empty() {
            return toggle_skill_apps_in(&conn, slug, &enabled_apps, &home_dir, &openclaw_dir);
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
    create_custom_skill_in(
        &conn,
        &CustomSkillInput {
            slug_raw,
            name,
            description: desc,
            content,
            enabled_apps: &enabled_apps,
        },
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
    let repos = super::db::get_meta_json_conn(conn, "skill_repos")?
        .filter(|v| v.as_array().is_some_and(|a| !a.is_empty()))
        .unwrap_or_else(default_skill_repos);
    Ok(json!({ "repos": repos }))
}

pub fn save_skill_repos(conn: &Connection, repos: &Value) -> Result<Value, String> {
    let arr = repos
        .as_array()
        .ok_or_else(|| "仓库列表必须是数组".to_string())?;
    let mut cleaned = Vec::new();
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
        let branch = item
            .get("branch")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("main");
        let subpath = item
            .get("subpath")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .trim_matches('/');
        let name = item
            .get("name")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| format!("{owner}/{repo}"));
        let id = item
            .get("id")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| format!("{owner}-{repo}").to_ascii_lowercase());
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
    super::db::set_meta_json_conn(conn, "skill_repos", &val)?;
    Ok(json!({ "ok": true, "repos": val }))
}

/// 浏览 GitHub 仓库中所有包含 `SKILL.md` 的技能目录（遵循全局出站代理）
pub async fn browse_skill_repo(
    owner: &str,
    repo: &str,
    branch: &str,
    subpath: &str,
) -> Result<Value, String> {
    let owner = owner.trim();
    let repo = repo.trim();
    let branch = if branch.trim().is_empty() {
        "main"
    } else {
        branch.trim()
    };
    let sub = subpath.trim().trim_matches('/');
    if owner.is_empty() || repo.is_empty() {
        return Err("缺少 GitHub 仓库 owner 或 repo".into());
    }
    let client = {
        let conn = super::db::open_default_db()?;
        super::db::build_http_client_with_proxy(&conn, 25)?
    };
    let tree_url =
        format!("https://api.github.com/repos/{owner}/{repo}/git/trees/{branch}?recursive=1");
    let resp = client
        .get(&tree_url)
        .header("user-agent", "ClawPanel-SwitchHub")
        .header("accept", "application/vnd.github+json")
        .send()
        .await
        .map_err(|e| format!("访问 GitHub 仓库失败: {e}"))?;
    let status = resp.status().as_u16();
    let text = resp.text().await.unwrap_or_default();
    if status >= 400 {
        let preview: String = text.chars().take(200).collect();
        return Err(format!("GitHub API 返回 HTTP {status}: {preview}"));
    }
    let doc: Value = serde_json::from_str(&text).map_err(|e| format!("解析仓库目录失败: {e}"))?;
    let tree = doc
        .get("tree")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();

    let installed_slugs: std::collections::HashSet<String> = {
        let conn = super::db::open_default_db()?;
        list_skill_registry_conn(&conn)?
            .into_iter()
            .map(|r| r.slug)
            .collect()
    };
    let mut skills = Vec::new();
    for entry in &tree {
        if entry.get("type").and_then(Value::as_str) != Some("blob") {
            continue;
        }
        let path = entry.get("path").and_then(Value::as_str).unwrap_or("");
        if !(path == "SKILL.md" || path.ends_with("/SKILL.md")) {
            continue;
        }
        if !sub.is_empty()
            && !path.starts_with(&format!("{sub}/"))
            && path != format!("{sub}/SKILL.md")
        {
            continue;
        }
        let dir = path.strip_suffix("/SKILL.md").unwrap_or("");
        let slug_candidate = dir
            .rsplit('/')
            .next()
            .filter(|s| !s.is_empty())
            .unwrap_or(repo);
        let slug = sanitize_slug(slug_candidate).unwrap_or_else(|_| slug_candidate.to_string());
        skills.push(json!({
            "slug": slug,
            "name": slug_candidate,
            "skillDir": dir,
            "skillMdPath": path,
            "owner": owner,
            "repo": repo,
            "branch": branch,
            "installed": installed_slugs.contains(&slug),
        }));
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
        "branch": branch,
        "count": skills.len(),
        "skills": skills,
    }))
}

/// 从 GitHub 仓库一键下载指定 Skill 目录到中心仓并注册
pub async fn install_repo_skill(
    owner: &str,
    repo: &str,
    branch: &str,
    skill_dir: &str,
    enabled_apps: &[String],
) -> Result<Value, String> {
    let owner = owner.trim();
    let repo = repo.trim();
    let branch = if branch.trim().is_empty() {
        "main"
    } else {
        branch.trim()
    };
    let dir_clean = skill_dir.trim().trim_matches('/');
    let slug_raw = dir_clean
        .rsplit('/')
        .next()
        .filter(|s| !s.is_empty())
        .unwrap_or(repo);
    let slug = sanitize_slug(slug_raw)?;

    let client = {
        let conn = super::db::open_default_db()?;
        super::db::build_http_client_with_proxy(&conn, 30)?
    };
    let tree_url =
        format!("https://api.github.com/repos/{owner}/{repo}/git/trees/{branch}?recursive=1");
    let resp = client
        .get(&tree_url)
        .header("user-agent", "ClawPanel-SwitchHub")
        .header("accept", "application/vnd.github+json")
        .send()
        .await
        .map_err(|e| format!("拉取仓库文件树失败: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("GitHub API 返回 HTTP {}", resp.status().as_u16()));
    }
    let doc: Value = resp
        .json()
        .await
        .map_err(|e| format!("解析文件树 JSON 失败: {e}"))?;
    let prefix = if dir_clean.is_empty() {
        String::new()
    } else {
        format!("{dir_clean}/")
    };
    let mut files: Vec<(String, String)> = Vec::new();
    if let Some(tree) = doc.get("tree").and_then(Value::as_array) {
        for entry in tree {
            if entry.get("type").and_then(Value::as_str) != Some("blob") {
                continue;
            }
            let p = entry.get("path").and_then(Value::as_str).unwrap_or("");
            let rel = if prefix.is_empty() {
                p
            } else if let Some(r) = p.strip_prefix(&prefix) {
                r
            } else {
                continue;
            };
            if rel.is_empty() || rel.contains("..") {
                continue;
            }
            files.push((p.to_string(), rel.to_string()));
            if files.len() >= 64 {
                break;
            }
        }
    }
    if files.is_empty() {
        return Err("目标 Skill 目录中未找到可下载文件".into());
    }

    let openclaw_dir = crate::commands::openclaw_dir();
    let home_dir = default_home_dir();
    let dest_root = central_skills_dir(&openclaw_dir).join(&slug);
    std::fs::create_dir_all(&dest_root).map_err(|e| format!("创建 Skill 目录失败: {e}"))?;

    for (repo_path, rel) in &files {
        let raw_url =
            format!("https://raw.githubusercontent.com/{owner}/{repo}/{branch}/{repo_path}");
        let r = client
            .get(&raw_url)
            .header("user-agent", "ClawPanel-SwitchHub")
            .send()
            .await
            .map_err(|e| format!("下载 {rel} 失败: {e}"))?;
        if !r.status().is_success() {
            return Err(format!("下载 {rel} 返回 HTTP {}", r.status().as_u16()));
        }
        let bytes = r.bytes().await.map_err(|e| e.to_string())?;
        let out_path = dest_root.join(rel);
        if let Some(parent) = out_path.parent() {
            std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        std::fs::write(&out_path, &bytes).map_err(|e| e.to_string())?;
    }

    let (name, description) = parse_skill_frontmatter(&dest_root, &slug);
    let rec = SkillRegistryRecord {
        id: format!("sk-{slug}"),
        slug: slug.clone(),
        name,
        description,
        source_type: "github".into(),
        source_url: format!("https://github.com/{owner}/{repo}/tree/{branch}/{dir_clean}"),
        store_rel_path: format!("skills/{slug}"),
        enabled_apps: Vec::new(),
        install_mode: "symlink".into(),
        updated_at: chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
    };
    let conn = super::db::open_default_db()?;
    upsert_skill_registry_conn(&conn, &rec)?;
    if !enabled_apps.is_empty() {
        return toggle_skill_apps_in(&conn, &slug, enabled_apps, &home_dir, &openclaw_dir);
    }
    Ok(json!({
        "ok": true,
        "skill": rec,
        "filesCount": files.len(),
        "warnings": [],
    }))
}

/// 从本地 `.zip` 压缩包（base64）安全导入 Skill（严格防范 Zip-Slip 路径穿越，递归识别 SKILL.md）
pub fn install_zip_skills_in(
    conn: &Connection,
    filename: &str,
    zip_base64: &str,
    enabled_apps: &[String],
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
    if bytes.len() > 25 * 1024 * 1024 {
        return Err("ZIP 技能包超过 25MB 安全上限".into());
    }

    let tmp_dir = std::env::temp_dir().join(format!(
        "clawpanel-skill-zip-{}-{}",
        std::process::id(),
        chrono::Utc::now().timestamp_millis()
    ));
    std::fs::create_dir_all(&tmp_dir).map_err(|e| e.to_string())?;

    let mut archive = zip::ZipArchive::new(std::io::Cursor::new(bytes))
        .map_err(|e| format!("无效的 ZIP 压缩包: {e}"))?;
    for i in 0..archive.len() {
        let mut entry = archive.by_index(i).map_err(|e| e.to_string())?;
        let Some(rel_path) = entry.enclosed_name().map(|p| p.to_path_buf()) else {
            let _ = std::fs::remove_dir_all(&tmp_dir);
            return Err("ZIP 包含非法路径穿越条目，已拒绝导入".into());
        };
        let out_path = tmp_dir.join(&rel_path);
        if entry.is_dir() {
            std::fs::create_dir_all(&out_path).map_err(|e| e.to_string())?;
        } else {
            if let Some(p) = out_path.parent() {
                std::fs::create_dir_all(p).map_err(|e| e.to_string())?;
            }
            let mut buf = Vec::new();
            entry.read_to_end(&mut buf).map_err(|e| e.to_string())?;
            std::fs::write(&out_path, buf).map_err(|e| e.to_string())?;
        }
    }

    // 递归查找所有包含 SKILL.md 的目录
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
                if p.is_dir() && !e.file_name().to_string_lossy().starts_with("__MACOSX") {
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
    let mut installed = Vec::new();
    for sdir in skill_dirs {
        let desired = if sdir == tmp_dir {
            Some(fallback_slug)
        } else {
            sdir.file_name().and_then(|s| s.to_str())
        };
        let res = scan_import_skill_in(conn, &sdir, desired, home_dir, openclaw_dir)?;
        let slug = res["skill"]["slug"].as_str().unwrap_or("").to_string();
        if !enabled_apps.is_empty() && !slug.is_empty() {
            let toggled = toggle_skill_apps_in(conn, &slug, enabled_apps, home_dir, openclaw_dir)?;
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
