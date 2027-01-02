//! 跨工具全局 Prompts / 规则预设引擎（Rust 桌面端）
//!
//! 统一管理多套 Markdown 系统规则预设，一键应用至各工具原生规则文件
//!（`CLAUDE.md` / `AGENTS.md` / `GEMINI.md` / `QWEN.md` / `SOUL.md` / `clawpanel-global.mdc` 等），
//! 写入前自动生成 SHA-256 原子快照并支持随时回滚。
//!
//! 安全不变量：
//! - 物理共享同一文件的兄弟应用（`codex`+`chatgpt`、`gemini-cli`+`antigravity`）同步更新 `activeApps`；
//! - Cursor `.mdc` 文件自动保留/注入 `alwaysApply: true` YAML Frontmatter；
//! - 严格校验 UTF-8 编码，剥离 BOM 而不破坏原有 CRLF 行尾；
//! - 重复导入/重名新建自动生成唯一 ID，绝不覆盖已有预设或清空 `activeApps`。

use super::catalog::{app_catalog, find_catalog_app, resolve_app_paths};
use super::db::{
    delete_prompt_preset_conn, get_prompt_preset_conn, list_app_preferences_conn,
    list_prompt_presets_conn, list_snapshots_conn, upsert_prompt_preset_conn, AppPreferenceRecord,
    PromptPresetRecord, SnapshotRecord,
};
use super::snapshot::{
    capture_snapshot, restore_snapshot, snapshots_root_in, unified_diff, write_text_atomic,
};
use rusqlite::Connection;
use serde::Serialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlannedPromptFile {
    pub app_ids: Vec<String>,
    pub path: String,
    pub exists: bool,
    pub changed: bool,
    #[serde(skip_serializing)]
    pub after: String,
    pub diff: String,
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

fn sha256_hex(content: &str) -> String {
    let mut h = Sha256::new();
    h.update(content.as_bytes());
    format!("{:x}", h.finalize())
}

fn canonical_path_key(p: &Path) -> String {
    let s = p.to_string_lossy().replace('\\', "/");
    if cfg!(windows) {
        s.to_ascii_lowercase()
    } else {
        s
    }
}

fn strip_bom(raw: &str) -> &str {
    raw.trim_start_matches('\u{feff}')
}

fn normalize_prompt_text(raw: &str) -> String {
    let trimmed = strip_bom(raw).replace("\r\n", "\n");
    if trimmed.is_empty() || trimmed.ends_with('\n') {
        trimmed
    } else {
        format!("{trimmed}\n")
    }
}

fn sanitize_preset_id(raw: &str) -> String {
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
    let trimmed = out.trim_matches('-');
    if trimmed.is_empty() {
        format!("prompt-{}", chrono::Utc::now().timestamp_millis())
    } else {
        trimmed.to_string()
    }
}

fn allocate_unique_preset_id(existing_ids: &BTreeSet<String>, base_id: &str) -> String {
    if !existing_ids.contains(base_id) {
        return base_id.to_string();
    }
    let mut idx = 2usize;
    loop {
        let candidate = format!("{base_id}-{idx}");
        if !existing_ids.contains(&candidate) {
            return candidate;
        }
        idx += 1;
    }
}

fn is_cursor_mdc_path(path: &Path) -> bool {
    path.extension()
        .and_then(|s| s.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case("mdc"))
}

/// 为 Cursor `.mdc` 规则文件保留现有 Frontmatter 并确保包含 `alwaysApply: true`
fn ensure_cursor_mdc_frontmatter(normalized_lf: &str) -> String {
    let text = normalize_prompt_text(normalized_lf);
    if let Some(rest) = text.strip_prefix("---\n") {
        if let Some(body) = rest.strip_prefix("---\n") {
            return format!("---\nalwaysApply: true\n---\n{body}");
        }
        let close_pos = rest
            .find("\n---\n")
            .map(|i| (i, 5usize))
            .or_else(|| rest.strip_suffix("\n---").map(|b| (b.len(), 4usize)));
        if let Some((end_idx, close_len)) = close_pos {
            let fm_raw = &rest[..end_idx];
            let body = &rest[end_idx + close_len..];
            let mut has_always_apply = false;
            let mut fm_lines: Vec<String> = if fm_raw.is_empty() {
                Vec::new()
            } else {
                fm_raw
                    .lines()
                    .map(|line| {
                        let trimmed = line.trim_start();
                        if trimmed.starts_with("alwaysApply")
                            && trimmed["alwaysApply".len()..].trim_start().starts_with(':')
                        {
                            has_always_apply = true;
                            "alwaysApply: true".to_string()
                        } else {
                            line.to_string()
                        }
                    })
                    .collect()
            };
            if !has_always_apply {
                fm_lines.push("alwaysApply: true".to_string());
            }
            let mut out = format!("---\n{}\n---\n{body}", fm_lines.join("\n"));
            if !out.ends_with('\n') {
                out.push('\n');
            }
            return out;
        }
    }
    if text.is_empty() {
        "---\nalwaysApply: true\n---\n".to_string()
    } else {
        format!("---\nalwaysApply: true\n---\n\n{text}")
    }
}

fn render_prompt_for_path(path: &Path, normalized_lf: &str) -> String {
    if is_cursor_mdc_path(path) {
        ensure_cursor_mdc_frontmatter(normalized_lf)
    } else {
        normalized_lf.to_string()
    }
}

fn preset_matches_digest(
    preset: &PromptPresetRecord,
    path: &Path,
    normalized_digest: &str,
) -> bool {
    let norm = normalize_prompt_text(&preset.content);
    if sha256_hex(&norm) == normalized_digest {
        return true;
    }
    if is_cursor_mdc_path(path) {
        return sha256_hex(&render_prompt_for_path(path, &norm)) == normalized_digest;
    }
    false
}

/// 校验快照备份相对路径未发生目录穿越，并返回合法快照内容（UTF-8）
fn read_verified_snapshot_text(
    openclaw_dir: &Path,
    snap: &SnapshotRecord,
) -> Result<Option<String>, String> {
    if snap.sha256_before == "ABSENT" {
        return Ok(None);
    }
    let rel = Path::new(&snap.backup_rel_path);
    if rel.is_absolute()
        || !rel
            .components()
            .all(|c| matches!(c, std::path::Component::Normal(_)))
    {
        return Err("快照备份路径非法".into());
    }
    let backup_path = snapshots_root_in(openclaw_dir).join(rel);
    let bytes = std::fs::read(&backup_path).map_err(|e| format!("读取快照备份失败: {e}"))?;
    if super::snapshot::sha256_hex(&bytes) != snap.sha256_before {
        return Err("快照校验和不一致".into());
    }
    let text = String::from_utf8(bytes).map_err(|_| "快照内容非 UTF-8 文本".to_string())?;
    Ok(Some(text))
}

/// 为当前激活的预设寻找进入面板管理之前的原始文件内容（`None` 表示原本不存在该文件）
fn resolve_pre_prompt_restore_target(
    conn: &Connection,
    openclaw_dir: &Path,
    owners: &[String],
    file_path: &Path,
    presets: &[PromptPresetRecord],
) -> Option<Option<String>> {
    let target_key = canonical_path_key(file_path);
    let mut seen_ids = BTreeSet::new();
    let mut candidates: Vec<SnapshotRecord> = Vec::new();
    for owner in owners {
        if let Ok(snaps) = list_snapshots_conn(conn, Some(owner), 100) {
            for s in snaps {
                if canonical_path_key(Path::new(&s.file_path)) == target_key
                    && seen_ids.insert(s.id.clone())
                {
                    candidates.push(s);
                }
            }
        }
    }
    candidates.sort_by(|a, b| b.created_at.cmp(&a.created_at));

    let prompt_snaps: Vec<&SnapshotRecord> = candidates
        .iter()
        .filter(|s| {
            s.reason.starts_with("prompt:") && !s.reason.starts_with("prompt:__deactivate__")
        })
        .collect();
    if prompt_snaps.is_empty() {
        return None;
    }

    for snap in &prompt_snaps {
        if snap.sha256_before == "ABSENT" {
            return Some(None);
        }
        if let Ok(Some(text)) = read_verified_snapshot_text(openclaw_dir, snap) {
            let digest = sha256_hex(&normalize_prompt_text(&text));
            let was_another_preset = presets
                .iter()
                .any(|p| preset_matches_digest(p, file_path, &digest));
            if !was_another_preset {
                return Some(Some(text));
            }
        }
    }

    // 若全部中间快照均为预设内容，回退至最早一次 prompt 快照的原始基线
    if let Some(earliest) = prompt_snaps.last() {
        if earliest.sha256_before == "ABSENT" {
            return Some(None);
        }
        if let Ok(Some(text)) = read_verified_snapshot_text(openclaw_dir, earliest) {
            return Some(Some(text));
        }
    }
    None
}

/// 严格按 UTF-8 读取 Prompt 文件；遇到 GBK/UTF-16 等非 UTF-8 文件返回明确错误
fn read_prompt_file_strict(path: &Path) -> Result<(bool, String, usize), String> {
    let bytes = match std::fs::read(path) {
        Ok(b) => b,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok((false, String::new(), 0)),
        Err(e) => return Err(format!("读取 Prompt 文件 {} 失败: {e}", path.display())),
    };
    let len = bytes.len();
    let raw = String::from_utf8(bytes).map_err(|_| {
        format!(
            "Prompt 文件 {} 不是有效的 UTF-8 编码，请先转换为 UTF-8 后再操作",
            path.display()
        )
    })?;
    Ok((true, raw, len))
}

fn build_path_to_sibling_apps(
    prefs: &HashMap<String, AppPreferenceRecord>,
    home_dir: &Path,
    openclaw_dir: &Path,
) -> Result<HashMap<String, Vec<String>>, String> {
    let mut map: HashMap<String, Vec<String>> = HashMap::new();
    for meta in app_catalog() {
        if !meta.capabilities.prompt {
            continue;
        }
        let paths = resolve_app_paths(&meta.id, home_dir, openclaw_dir, prefs.get(&meta.id))?;
        let Some(pf) = paths.prompt_file else {
            continue;
        };
        map.entry(canonical_path_key(&pf))
            .or_default()
            .push(meta.id.clone());
    }
    Ok(map)
}

pub fn builtin_prompt_templates() -> Value {
    json!([
        {
            "id": "engineering-concise",
            "name": "高效工程实践（精简中文）",
            "description": "强调直接定位根因、最小改动、验证后再汇报",
            "content": "# 全局开发准则\n\n- 优先阅读现有代码与上下文，再提出修改方案。\n- 改动保持最小且原子化，禁止无故重构无关模块。\n- 所有代码注释使用中文，保持接口向后兼容。\n- 修改完成后必须运行构建或测试验证结果，如实汇报未覆盖项。\n"
        },
        {
            "id": "architect-review",
            "name": "架构审查与安全护栏",
            "description": "偏重边界条件、并发安全、凭据脱敏与错误处理",
            "content": "# 架构与安全约束\n\n- 严禁将 API Key、Token 或私钥硬编码或写入日志。\n- 所有外部输入必须先校验边界条件与路径穿越。\n- 文件写入优先采用原子替换并在写入前留存快照。\n- 给出修改建议时同步说明风险面与回滚路径。\n"
        }
    ])
}

pub fn list_prompts_overview_in(
    conn: &Connection,
    home_dir: &Path,
    openclaw_dir: &Path,
) -> Result<Value, String> {
    let presets = list_prompt_presets_conn(conn)?;
    let prefs: HashMap<String, AppPreferenceRecord> = list_app_preferences_conn(conn)?
        .into_iter()
        .map(|p| (p.app_id.clone(), p))
        .collect();

    let mut live_apps = Vec::new();
    for meta in app_catalog() {
        if !meta.capabilities.prompt {
            continue;
        }
        let paths = resolve_app_paths(&meta.id, home_dir, openclaw_dir, prefs.get(&meta.id))?;
        let Some(pf) = paths.prompt_file else {
            continue;
        };
        let exists = pf.is_file();
        let mut raw = String::new();
        let mut bytes = 0usize;
        let mut non_utf8 = false;
        if exists {
            let buf = std::fs::read(&pf).unwrap_or_default();
            bytes = buf.len();
            match String::from_utf8(buf) {
                Ok(text) => raw = text,
                Err(_) => non_utf8 = true,
            }
        }
        let digest = if exists && !non_utf8 {
            sha256_hex(&normalize_prompt_text(&raw))
        } else {
            String::new()
        };

        let mut matched = String::new();
        if exists && !non_utf8 {
            // 同哈希匹配优先选择当前已激活该应用的预设，其次取最新更新预设（presets 已按 updated_at DESC 排序）
            let found = presets
                .iter()
                .find(|p| {
                    p.active_apps.iter().any(|a| a == &meta.id)
                        && preset_matches_digest(p, &pf, &digest)
                })
                .or_else(|| {
                    presets
                        .iter()
                        .find(|p| preset_matches_digest(p, &pf, &digest))
                });
            if let Some(p) = found {
                matched = p.id.clone();
            }
        }

        live_apps.push(json!({
            "appId": meta.id,
            "name": meta.name,
            "glyph": meta.glyph,
            "promptFile": pf.to_string_lossy(),
            "exists": exists,
            "bytes": bytes,
            "nonUtf8": non_utf8,
            "sha256Short": digest.chars().take(10).collect::<String>(),
            "matchedPresetId": matched,
        }));
    }

    Ok(json!({
        "presets": presets,
        "liveApps": live_apps,
        "templates": builtin_prompt_templates(),
    }))
}

pub fn save_prompt_preset(conn: &Connection, payload: &Value) -> Result<Value, String> {
    let requested_id = payload
        .get("id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let existing = requested_id.and_then(|id| get_prompt_preset_conn(conn, id).ok().flatten());
    let name = payload
        .get("name")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| existing.as_ref().map(|e| e.name.as_str()))
        .ok_or_else(|| "Prompt 预设名称不能为空".to_string())?
        .to_string();

    let id = if let Some(req_id) = requested_id {
        sanitize_preset_id(req_id)
    } else {
        let existing_ids: BTreeSet<String> = list_prompt_presets_conn(conn)?
            .into_iter()
            .map(|p| p.id)
            .collect();
        allocate_unique_preset_id(&existing_ids, &sanitize_preset_id(&name))
    };

    let description = payload
        .get("description")
        .and_then(Value::as_str)
        .map(|s| s.trim().to_string())
        .unwrap_or_else(|| {
            existing
                .as_ref()
                .map(|e| e.description.clone())
                .unwrap_or_default()
        });
    let content = payload
        .get("content")
        .and_then(Value::as_str)
        .map(str::to_string)
        .unwrap_or_else(|| {
            existing
                .as_ref()
                .map(|e| e.content.clone())
                .unwrap_or_default()
        });

    let mut targets = BTreeSet::new();
    match payload.get("targetApps") {
        Some(Value::Array(arr)) => {
            for v in arr {
                if let Some(s) = v.as_str().map(str::trim).filter(|s| !s.is_empty()) {
                    if find_catalog_app(s).is_some_and(|a| a.capabilities.prompt) {
                        targets.insert(s.to_string());
                    }
                }
            }
        }
        _ => {
            if let Some(prev) = existing.as_ref() {
                for a in &prev.target_apps {
                    targets.insert(a.clone());
                }
            }
        }
    }

    let rec = PromptPresetRecord {
        id,
        name,
        description,
        content,
        target_apps: targets.into_iter().collect(),
        active_apps: existing.map(|e| e.active_apps).unwrap_or_default(),
        updated_at: chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
    };
    upsert_prompt_preset_conn(conn, &rec)?;
    Ok(json!({ "preset": rec }))
}

pub fn delete_prompt_preset(conn: &Connection, id: &str) -> Result<Value, String> {
    let deleted = delete_prompt_preset_conn(conn, id)?;
    Ok(json!({ "deleted": deleted }))
}

/// 按物理文件路径聚合目标应用及其共享兄弟应用，确保共享文件操作（启用/停用）严格一致
fn collect_prompt_target_groups(
    app_ids: &[String],
    prefs: &HashMap<String, AppPreferenceRecord>,
    home_dir: &Path,
    openclaw_dir: &Path,
) -> Result<Vec<(PathBuf, Vec<String>)>, String> {
    let path_to_siblings = build_path_to_sibling_apps(prefs, home_dir, openclaw_dir)?;
    let mut by_path: BTreeMap<String, (PathBuf, Vec<String>)> = BTreeMap::new();
    for raw_id in app_ids {
        let Some(meta) = find_catalog_app(raw_id) else {
            continue;
        };
        if !meta.capabilities.prompt {
            continue;
        }
        let paths = resolve_app_paths(&meta.id, home_dir, openclaw_dir, prefs.get(&meta.id))?;
        let Some(pf) = paths.prompt_file else {
            continue;
        };
        let key = canonical_path_key(&pf);
        by_path.entry(key.clone()).or_insert_with(|| {
            let siblings = path_to_siblings
                .get(&key)
                .cloned()
                .unwrap_or_else(|| vec![meta.id.clone()]);
            (pf, siblings)
        });
    }
    Ok(by_path.into_values().collect())
}

/// 停用指定应用（及其共享物理规则文件的兄弟应用）的全局 Prompt 规则：
/// 若磁盘仍为面板激活预设，则安全回滚至接入面板前的原始文件或移除；若已被手工改写，则保留磁盘文件仅解除激活状态
fn deactivate_prompt_apps_in(
    conn: &Connection,
    app_ids: &[String],
    dry_run: bool,
    home_dir: &Path,
    openclaw_dir: &Path,
) -> Result<Value, String> {
    if app_ids.is_empty() {
        return Err("停用全局 Prompt 时请至少选择一个目标应用".into());
    }
    let prefs: HashMap<String, AppPreferenceRecord> = list_app_preferences_conn(conn)?
        .into_iter()
        .map(|p| (p.app_id.clone(), p))
        .collect();
    let groups = collect_prompt_target_groups(app_ids, &prefs, home_dir, openclaw_dir)?;
    if groups.is_empty() {
        return Err("未找到支持全局 Prompt 的目标应用".into());
    }

    let presets = list_prompt_presets_conn(conn)?;
    let mut plan = Vec::new();
    let mut remove_flags = Vec::new();
    let mut warnings = Vec::new();

    for (pf, owners) in groups {
        let (exists, before, _) = read_prompt_file_strict(&pf)?;
        let label = pf
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("PROMPT.md");
        if !exists {
            plan.push(PlannedPromptFile {
                app_ids: owners,
                path: pf.to_string_lossy().into_owned(),
                exists: false,
                changed: false,
                after: String::new(),
                diff: String::new(),
            });
            remove_flags.push(false);
            continue;
        }

        let before_digest = sha256_hex(&normalize_prompt_text(&before));
        let matches_active = presets.iter().any(|p| {
            p.active_apps.iter().any(|a| owners.contains(a))
                && preset_matches_digest(p, &pf, &before_digest)
        });
        if !matches_active {
            warnings.push(format!(
                "{} 已被外部修改或并非当前激活预设内容，已保留磁盘文件并仅取消面板激活状态",
                pf.display()
            ));
            plan.push(PlannedPromptFile {
                app_ids: owners,
                path: pf.to_string_lossy().into_owned(),
                exists: true,
                changed: false,
                after: before,
                diff: String::new(),
            });
            remove_flags.push(false);
            continue;
        }

        let restore_target =
            resolve_pre_prompt_restore_target(conn, openclaw_dir, &owners, &pf, &presets)
                .unwrap_or(None);
        match restore_target {
            Some(orig_text) => {
                let changed = before != orig_text;
                let diff = unified_diff(label, &before, &orig_text);
                plan.push(PlannedPromptFile {
                    app_ids: owners,
                    path: pf.to_string_lossy().into_owned(),
                    exists: true,
                    changed,
                    after: orig_text,
                    diff,
                });
                remove_flags.push(false);
            }
            None => {
                let diff = unified_diff(label, &before, "");
                plan.push(PlannedPromptFile {
                    app_ids: owners,
                    path: pf.to_string_lossy().into_owned(),
                    exists: true,
                    changed: true,
                    after: String::new(),
                    diff,
                });
                remove_flags.push(true);
            }
        }
    }

    if dry_run {
        return Ok(json!({
            "ok": true,
            "dryRun": true,
            "deactivated": true,
            "warnings": warnings,
            "files": plan,
        }));
    }

    let mut snapshots = Vec::new();
    let mut rollback_snaps = Vec::new();
    let mut written = Vec::new();
    let write_res: Result<(), String> = (|| {
        for (item, should_remove) in plan.iter().zip(remove_flags.iter()) {
            if !item.changed {
                continue;
            }
            let target = PathBuf::from(&item.path);
            let mut first_snap = true;
            for owner in &item.app_ids {
                let snap =
                    capture_snapshot(conn, openclaw_dir, owner, &target, "prompt:__deactivate__")?;
                if first_snap {
                    rollback_snaps.push(snap.clone());
                    first_snap = false;
                }
                snapshots.push(snap);
            }
            if *should_remove {
                std::fs::remove_file(&target)
                    .map_err(|e| format!("移除规则文件 {} 失败: {e}", target.display()))?;
            } else {
                write_text_atomic(&target, &item.after, false)?;
            }
            written.push(item.path.clone());
        }
        Ok(())
    })();

    if let Err(err) = write_res {
        for snap in rollback_snaps.iter().rev() {
            let _ = restore_snapshot(conn, openclaw_dir, &snap.id);
        }
        return Err(err);
    }

    let deactivated_set: BTreeSet<String> = plan
        .iter()
        .flat_map(|p| p.app_ids.iter().cloned())
        .collect();
    for mut preset in list_prompt_presets_conn(conn)? {
        let prev_len = preset.active_apps.len();
        preset.active_apps.retain(|a| !deactivated_set.contains(a));
        if preset.active_apps.len() != prev_len {
            preset.updated_at =
                chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
            upsert_prompt_preset_conn(conn, &preset)?;
        }
    }

    let deactivated_apps: Vec<String> = deactivated_set.into_iter().collect();
    Ok(json!({
        "ok": true,
        "dryRun": false,
        "deactivated": true,
        "deactivatedApps": deactivated_apps,
        "preset": Value::Null,
        "filesWritten": written,
        "snapshots": snapshots,
        "warnings": warnings,
        "files": plan,
    }))
}

pub fn apply_prompt_preset_in(
    conn: &Connection,
    preset_id: &str,
    app_ids: &[String],
    dry_run: bool,
    home_dir: &Path,
    openclaw_dir: &Path,
) -> Result<Value, String> {
    let trimmed_id = preset_id.trim();
    if trimmed_id.is_empty() || trimmed_id == "__deactivate__" {
        return deactivate_prompt_apps_in(conn, app_ids, dry_run, home_dir, openclaw_dir);
    }

    let mut preset = get_prompt_preset_conn(conn, trimmed_id)?
        .ok_or_else(|| format!("Prompt 预设不存在: {trimmed_id}"))?;
    let target_list: Vec<String> = if app_ids.is_empty() {
        preset.target_apps.clone()
    } else {
        app_ids.to_vec()
    };
    if target_list.is_empty() {
        return Err("请至少选择一个目标应用".into());
    }
    let prefs: HashMap<String, AppPreferenceRecord> = list_app_preferences_conn(conn)?
        .into_iter()
        .map(|p| (p.app_id.clone(), p))
        .collect();
    let groups = collect_prompt_target_groups(&target_list, &prefs, home_dir, openclaw_dir)?;
    let normalized_lf = normalize_prompt_text(&preset.content);
    let all_presets = list_prompt_presets_conn(conn)?;

    let mut plan = Vec::new();
    let mut warnings = Vec::new();
    for (pf, owners) in groups {
        let (exists, before, _) = read_prompt_file_strict(&pf)?;
        let rendered_lf = render_prompt_for_path(&pf, &normalized_lf);
        let preserve_crlf = exists && before.contains("\r\n");
        let after = if preserve_crlf {
            rendered_lf.replace('\n', "\r\n")
        } else {
            rendered_lf
        };
        if exists && before != after {
            let before_digest = sha256_hex(&normalize_prompt_text(&before));
            let is_managed_on_disk = all_presets
                .iter()
                .any(|p| preset_matches_digest(p, &pf, &before_digest));
            if !is_managed_on_disk {
                warnings.push(format!(
                    "{} 为未纳管的本地规则文件，启用预设将覆盖原内容（已自动创建快照可回滚）",
                    pf.display()
                ));
            }
        }
        let label = pf
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("PROMPT.md");
        let diff = unified_diff(label, &before, &after);
        plan.push(PlannedPromptFile {
            app_ids: owners,
            path: pf.to_string_lossy().into_owned(),
            exists,
            changed: before != after,
            after,
            diff,
        });
    }

    if dry_run {
        return Ok(json!({ "ok": true, "dryRun": true, "warnings": warnings, "files": plan }));
    }

    let mut snapshots = Vec::new();
    let mut rollback_snaps = Vec::new();
    let mut written = Vec::new();
    let write_res: Result<(), String> = (|| {
        for item in &plan {
            if !item.changed {
                continue;
            }
            let target = PathBuf::from(&item.path);
            let mut first_snap = true;
            // 为共享同一物理规则文件的所有关联应用登记快照索引，确保任意应用筛选均可见
            let owners_iter: Vec<&str> = if item.app_ids.is_empty() {
                vec!["prompt"]
            } else {
                item.app_ids.iter().map(String::as_str).collect()
            };
            for owner in owners_iter {
                let snap = capture_snapshot(
                    conn,
                    openclaw_dir,
                    owner,
                    &target,
                    &format!("prompt:{}", preset.id),
                )?;
                if first_snap {
                    rollback_snaps.push(snap.clone());
                    first_snap = false;
                }
                snapshots.push(snap);
            }
            write_text_atomic(&target, &item.after, false)?;
            written.push(item.path.clone());
        }
        Ok(())
    })();

    if let Err(err) = write_res {
        for snap in rollback_snaps.iter().rev() {
            let _ = restore_snapshot(conn, openclaw_dir, &snap.id);
        }
        return Err(err);
    }

    // 同步更新所有受影响物理文件的全部兄弟应用 activeApps
    let applied_set: BTreeSet<String> = plan
        .iter()
        .flat_map(|p| p.app_ids.iter().cloned())
        .collect();
    for mut other in list_prompt_presets_conn(conn)? {
        if other.id == preset.id {
            continue;
        }
        let prev_len = other.active_apps.len();
        other.active_apps.retain(|a| !applied_set.contains(a));
        if other.active_apps.len() != prev_len {
            upsert_prompt_preset_conn(conn, &other)?;
        }
    }
    let mut next_active: BTreeSet<String> = preset.active_apps.iter().cloned().collect();
    for a in applied_set {
        next_active.insert(a);
    }
    preset.active_apps = next_active.into_iter().collect();
    preset.updated_at = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    upsert_prompt_preset_conn(conn, &preset)?;

    Ok(json!({
        "ok": true,
        "dryRun": false,
        "preset": preset,
        "filesWritten": written,
        "snapshots": snapshots,
        "warnings": warnings,
        "files": plan,
    }))
}

pub fn import_prompt_from_app_in(
    conn: &Connection,
    app_id: &str,
    name: Option<&str>,
    home_dir: &Path,
    openclaw_dir: &Path,
) -> Result<Value, String> {
    let meta = find_catalog_app(app_id).ok_or_else(|| format!("未知应用: {app_id}"))?;
    if !meta.capabilities.prompt {
        return Err(format!("{} 不支持全局 Prompt 文件", meta.name));
    }
    let prefs: HashMap<String, AppPreferenceRecord> = list_app_preferences_conn(conn)?
        .into_iter()
        .map(|p| (p.app_id.clone(), p))
        .collect();
    let paths = resolve_app_paths(&meta.id, home_dir, openclaw_dir, prefs.get(&meta.id))?;
    let pf = paths
        .prompt_file
        .ok_or_else(|| format!("{} 未配置 Prompt 文件路径", meta.name))?;
    if !pf.is_file() {
        return Err(format!("文件不存在: {}", pf.display()));
    }
    let (_, raw_content, _) = read_prompt_file_strict(&pf)?;
    let content = strip_bom(&raw_content).to_string();
    let custom_title = name.map(str::trim).filter(|s| !s.is_empty());
    let title = custom_title
        .map(str::to_string)
        .unwrap_or_else(|| format!("{} 现有规则", meta.name));
    let base_id = sanitize_preset_id(&format!("imported-{}", meta.id));

    let existing_presets = list_prompt_presets_conn(conn)?;
    let existing_ids: BTreeSet<String> = existing_presets.iter().map(|p| p.id.clone()).collect();
    let base_existing = get_prompt_preset_conn(conn, &base_id)?;

    // 共享同一物理规则文件的兄弟应用（如 codex + chatgpt、gemini-cli + antigravity）同步写入 activeApps
    let path_to_siblings = build_path_to_sibling_apps(&prefs, home_dir, openclaw_dir)?;
    let siblings = path_to_siblings
        .get(&canonical_path_key(&pf))
        .cloned()
        .unwrap_or_else(|| vec![meta.id.clone()]);

    let mut id = base_id.clone();
    let mut target_apps: BTreeSet<String> = siblings.iter().cloned().collect();
    let mut active_apps: BTreeSet<String> = siblings.iter().cloned().collect();

    if let Some(prev) = base_existing {
        let same_content = normalize_prompt_text(&prev.content) == normalize_prompt_text(&content);
        let same_name = custom_title.is_none_or(|t| t == prev.name);
        if same_content && same_name {
            id = prev.id.clone();
            target_apps.extend(prev.target_apps);
            active_apps.extend(prev.active_apps);
        } else {
            id = allocate_unique_preset_id(&existing_ids, &base_id);
        }
    }

    let sibling_set: BTreeSet<String> = siblings.into_iter().collect();
    for mut other in existing_presets {
        if other.id == id {
            continue;
        }
        let prev_len = other.active_apps.len();
        other.active_apps.retain(|a| !sibling_set.contains(a));
        if other.active_apps.len() != prev_len {
            upsert_prompt_preset_conn(conn, &other)?;
        }
    }

    let rec = PromptPresetRecord {
        id,
        name: title,
        description: format!("从 {} 导入", pf.display()),
        content,
        target_apps: target_apps.into_iter().collect(),
        active_apps: active_apps.into_iter().collect(),
        updated_at: chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
    };
    upsert_prompt_preset_conn(conn, &rec)?;
    Ok(json!({ "ok": true, "preset": rec }))
}

pub fn list_prompts_overview(conn: &Connection) -> Result<Value, String> {
    list_prompts_overview_in(conn, &default_home_dir(), &crate::commands::openclaw_dir())
}

pub fn apply_prompt_preset(
    conn: &Connection,
    preset_id: &str,
    app_ids: &[String],
    dry_run: bool,
) -> Result<Value, String> {
    apply_prompt_preset_in(
        conn,
        preset_id,
        app_ids,
        dry_run,
        &default_home_dir(),
        &crate::commands::openclaw_dir(),
    )
}

pub fn import_prompt_from_app(
    conn: &Connection,
    app_id: &str,
    name: Option<&str>,
) -> Result<Value, String> {
    import_prompt_from_app_in(
        conn,
        app_id,
        name,
        &default_home_dir(),
        &crate::commands::openclaw_dir(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "clawpanel-prompts-test-{tag}-{}-{}",
            std::process::id(),
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn shared_file_active_apps_sync_unique_import_and_cursor_mdc() {
        let home = temp_dir("prompts");
        let openclaw = home.join(".openclaw");
        std::fs::create_dir_all(&openclaw).unwrap();
        let conn = super::super::db::open_db_at(&openclaw).unwrap();

        // 1. 共享文件 codex + chatgpt 同步 activeApps
        let a = save_prompt_preset(
            &conn,
            &json!({ "name": "Shared Rules", "content": "# A\n", "targetApps": ["codex"] }),
        )
        .unwrap();
        let a_id = a["preset"]["id"].as_str().unwrap().to_string();
        apply_prompt_preset_in(&conn, &a_id, &["codex".into()], false, &home, &openclaw).unwrap();
        let a_after = get_prompt_preset_conn(&conn, &a_id).unwrap().unwrap();
        assert!(a_after.active_apps.contains(&"codex".to_string()));
        assert!(a_after.active_apps.contains(&"chatgpt".to_string()));

        // 同名新建绝不覆盖原预设及其 activeApps
        let b = save_prompt_preset(
            &conn,
            &json!({ "name": "Shared Rules", "content": "# B\n", "targetApps": ["codex"] }),
        )
        .unwrap();
        let b_id = b["preset"]["id"].as_str().unwrap().to_string();
        assert_ne!(a_id, b_id);
        let a_still = get_prompt_preset_conn(&conn, &a_id).unwrap().unwrap();
        assert!(a_still.active_apps.contains(&"chatgpt".to_string()));

        // 应用 B 到 chatgpt 时，A 的 codex 与 chatgpt 均被清除
        apply_prompt_preset_in(&conn, &b_id, &["chatgpt".into()], false, &home, &openclaw).unwrap();
        let a_cleared = get_prompt_preset_conn(&conn, &a_id).unwrap().unwrap();
        assert!(a_cleared.active_apps.is_empty());

        // 2. 兼容旧 Cursor 目录：.cursor 存在时 .mdc 自动注入 alwaysApply: true，且总览仍可按 grok-build 匹配
        std::fs::create_dir_all(home.join(".cursor")).unwrap();
        apply_prompt_preset_in(&conn, &b_id, &["cursor".into()], false, &home, &openclaw).unwrap();
        let mdc = std::fs::read_to_string(
            home.join(".cursor")
                .join("rules")
                .join("clawpanel-global.mdc"),
        )
        .unwrap();
        assert!(mdc.contains("alwaysApply: true"));
        let overview = list_prompts_overview_in(&conn, &home, &openclaw).unwrap();
        let grok_live = overview["liveApps"]
            .as_array()
            .unwrap()
            .iter()
            .find(|x| x["appId"] == "grok-build")
            .unwrap();
        assert_eq!(grok_live["matchedPresetId"], b_id);

        // 3. 重复导入不同内容不覆盖 imported-codex
        let imp1 = import_prompt_from_app_in(&conn, "codex", None, &home, &openclaw).unwrap();
        std::fs::write(home.join(".codex").join("AGENTS.md"), "# Modified\n").unwrap();
        let imp2 = import_prompt_from_app_in(&conn, "codex", None, &home, &openclaw).unwrap();
        assert_ne!(imp1["preset"]["id"], imp2["preset"]["id"]);

        // 4. 非 UTF-8 文件禁止以空串 diff 覆写
        std::fs::write(home.join(".codex").join("AGENTS.md"), [0xFFu8, 0xFE, 0x00]).unwrap();
        assert!(
            apply_prompt_preset_in(&conn, &b_id, &["codex".into()], true, &home, &openclaw)
                .is_err()
        );

        // 5. 停用能力 + 兄弟共享快照索引 + 停用回滚（含空文件清理与原内容还原）
        let orig_agents = "# Hand-written Codex Rules\n";
        std::fs::write(home.join(".codex").join("AGENTS.md"), orig_agents).unwrap();
        apply_prompt_preset_in(&conn, &b_id, &["codex".into()], false, &home, &openclaw).unwrap();
        // 按兄弟应用 chatgpt 也能查到共享文件快照
        let chatgpt_snaps = list_snapshots_conn(&conn, Some("chatgpt"), 20).unwrap();
        assert!(!chatgpt_snaps.is_empty());
        // 使用 "__deactivate__" 停用 codex，应联动清理 chatgpt activeApps 并回滚原始 AGENTS.md
        let deact = apply_prompt_preset_in(
            &conn,
            "__deactivate__",
            &["codex".into()],
            false,
            &home,
            &openclaw,
        )
        .unwrap();
        assert_eq!(deact["deactivated"], true);
        assert_eq!(
            std::fs::read_to_string(home.join(".codex").join("AGENTS.md")).unwrap(),
            orig_agents
        );
        let b_after = get_prompt_preset_conn(&conn, &b_id).unwrap().unwrap();
        assert!(!b_after.active_apps.contains(&"codex".to_string()));
        assert!(!b_after.active_apps.contains(&"chatgpt".to_string()));
        assert!(b_after.active_apps.contains(&"grok-build".to_string()));

        // 从零创建 claude-code 规则后再使用 "" 停用，应安全清理新建文件并保留停用快照
        apply_prompt_preset_in(
            &conn,
            &a_id,
            &["claude-code".into()],
            false,
            &home,
            &openclaw,
        )
        .unwrap();
        assert!(home.join(".claude").join("CLAUDE.md").is_file());
        apply_prompt_preset_in(&conn, "", &["claude-code".into()], false, &home, &openclaw)
            .unwrap();
        assert!(!home.join(".claude").join("CLAUDE.md").exists());

        let _ = std::fs::remove_dir_all(&home);
    }
}
