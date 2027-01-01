//! 跨工具全局 Prompts / 规则预设引擎（Rust 桌面端）
//!
//! 统一管理多套 Markdown 系统规则预设，一键应用至各工具原生规则文件
//!（`CLAUDE.md` / `AGENTS.md` / `GEMINI.md` / `QWEN.md` / `SOUL.md` / `clawpanel-global.mdc` 等），
//! 写入前自动生成 SHA-256 原子快照并支持随时回滚。

use super::catalog::{app_catalog, find_catalog_app, resolve_app_paths};
use super::db::{
    delete_prompt_preset_conn, get_prompt_preset_conn, list_app_preferences_conn,
    list_prompt_presets_conn, upsert_prompt_preset_conn, AppPreferenceRecord, PromptPresetRecord,
};
use super::snapshot::{capture_snapshot, restore_snapshot, unified_diff, write_text_atomic};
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

fn sanitize_preset_id(raw: &str) -> String {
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
    let trimmed = cleaned.trim_matches('-');
    if trimmed.is_empty() {
        format!("prompt-{}", chrono::Utc::now().timestamp_millis())
    } else {
        trimmed.to_string()
    }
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

    let mut hash_to_preset: HashMap<String, String> = HashMap::new();
    for p in &presets {
        let norm = normalize_prompt_text(&p.content);
        hash_to_preset.insert(sha256_hex(&norm), p.id.clone());
    }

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
        let raw = if exists {
            std::fs::read_to_string(&pf).unwrap_or_default()
        } else {
            String::new()
        };
        let norm = normalize_prompt_text(&raw);
        let digest = if exists {
            sha256_hex(&norm)
        } else {
            String::new()
        };
        let matched = if exists {
            hash_to_preset.get(&digest).cloned().unwrap_or_default()
        } else {
            String::new()
        };
        live_apps.push(json!({
            "appId": meta.id,
            "name": meta.name,
            "glyph": meta.glyph,
            "promptFile": pf.to_string_lossy(),
            "exists": exists,
            "bytes": raw.len(),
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

fn normalize_prompt_text(raw: &str) -> String {
    let trimmed = raw.replace("\r\n", "\n");
    if trimmed.is_empty() || trimmed.ends_with('\n') {
        trimmed
    } else {
        format!("{trimmed}\n")
    }
}

pub fn save_prompt_preset(conn: &Connection, payload: &Value) -> Result<Value, String> {
    let existing = payload
        .get("id")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .and_then(|id| get_prompt_preset_conn(conn, id).ok().flatten());
    let name = payload
        .get("name")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| existing.as_ref().map(|e| e.name.as_str()))
        .ok_or_else(|| "Prompt 预设名称不能为空".to_string())?
        .to_string();
    let id = payload
        .get("id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(sanitize_preset_id)
        .or_else(|| existing.as_ref().map(|e| e.id.clone()))
        .unwrap_or_else(|| sanitize_preset_id(&name));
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

pub fn apply_prompt_preset_in(
    conn: &Connection,
    preset_id: &str,
    app_ids: &[String],
    dry_run: bool,
    home_dir: &Path,
    openclaw_dir: &Path,
) -> Result<Value, String> {
    let mut preset = get_prompt_preset_conn(conn, preset_id)?
        .ok_or_else(|| format!("Prompt 预设不存在: {preset_id}"))?;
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
    let after = normalize_prompt_text(&preset.content);

    // 按物理路径去重，避免共享同文件的工具（如 codex + chatgpt、gemini-cli + antigravity）重复写入
    let mut by_path: BTreeMap<String, (PathBuf, Vec<String>)> = BTreeMap::new();
    for raw_id in &target_list {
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
        by_path
            .entry(key)
            .or_insert_with(|| (pf, Vec::new()))
            .1
            .push(meta.id.clone());
    }

    let mut plan = Vec::new();
    for (pf, owners) in by_path.into_values() {
        let before = std::fs::read_to_string(&pf).unwrap_or_default();
        let label = pf
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("PROMPT.md");
        let diff = unified_diff(label, &before, &after);
        plan.push(PlannedPromptFile {
            app_ids: owners,
            path: pf.to_string_lossy().into_owned(),
            exists: pf.is_file(),
            changed: before != after,
            after: after.clone(),
            diff,
        });
    }

    if dry_run {
        return Ok(json!({ "ok": true, "dryRun": true, "files": plan }));
    }

    let mut snapshots = Vec::new();
    let mut written = Vec::new();
    let write_res: Result<(), String> = (|| {
        for item in &plan {
            if !item.changed {
                continue;
            }
            let target = PathBuf::from(&item.path);
            let owner = item.app_ids.first().map(String::as_str).unwrap_or("prompt");
            let snap = capture_snapshot(
                conn,
                openclaw_dir,
                owner,
                &target,
                &format!("prompt:{}", preset.id),
            )?;
            snapshots.push(snap);
            write_text_atomic(&target, &item.after, false)?;
            written.push(item.path.clone());
        }
        Ok(())
    })();

    if let Err(err) = write_res {
        for snap in snapshots.iter().rev() {
            let _ = restore_snapshot(conn, openclaw_dir, &snap.id);
        }
        return Err(err);
    }

    // 更新 activeApps：从其他预设中移除本次覆盖的应用，并加入当前预设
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
    upsert_prompt_preset_conn(conn, &preset)?;

    Ok(json!({
        "ok": true,
        "dryRun": false,
        "preset": preset,
        "filesWritten": written,
        "snapshots": snapshots,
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
    let content = std::fs::read_to_string(&pf).map_err(|e| format!("读取 Prompt 文件失败: {e}"))?;
    let title = name
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| format!("{} 现有规则", meta.name));
    let id = sanitize_preset_id(&format!("imported-{}", meta.id));
    let rec = PromptPresetRecord {
        id,
        name: title,
        description: format!("从 {} 导入", pf.display()),
        content,
        target_apps: vec![meta.id.clone()],
        active_apps: vec![meta.id.clone()],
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
