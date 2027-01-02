//! 外部 CLI 配置文件的原子快照、Diff 预览与一键回滚引擎
//!
//! 写入外部配置文件前的严格顺序：
//! 1. 读取旧内容并计算 SHA-256；
//! 2. 将旧内容落盘至 `openclaw_dir()/clawpanel/snapshots/<app_id>/<snap_id>.bak`（Unix `0600`）；
//! 3. 写入 `config_snapshots` 表；
//! 4. 原子写入新内容（临时文件 + rename）；
//! 5. 失败时自动按快照回滚。

use super::db::{
    get_snapshot_conn, insert_snapshot_conn, prune_old_snapshots_conn, switch_dir_in,
    SnapshotRecord,
};
use rand::RngCore;
use rusqlite::Connection;
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};

const SNAPSHOTS_SUBDIR: &str = "snapshots";

pub fn snapshots_root_in(base_openclaw_dir: &Path) -> PathBuf {
    switch_dir_in(base_openclaw_dir).join(SNAPSHOTS_SUBDIR)
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn new_snapshot_id() -> String {
    let mut rand_bytes = [0u8; 4];
    rand::rngs::OsRng.fill_bytes(&mut rand_bytes);
    let suffix: String = rand_bytes.iter().map(|b| format!("{b:02x}")).collect();
    let ts = chrono::Utc::now().format("%Y%m%d-%H%M%S");
    format!("snap-{ts}-{suffix}")
}

fn sanitize_app_segment(app_id: &str) -> String {
    let clean: String = app_id
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .collect();
    if clean.is_empty() {
        "unknown".into()
    } else {
        clean
    }
}

/// 生成人类可读的行级统一 Diff（避免引入额外 diff crate，LCS 精准比对中小配置文件）
pub fn unified_diff(path_label: &str, before: &str, after: &str) -> String {
    if before == after {
        return String::new();
    }
    let a: Vec<&str> = before.lines().collect();
    let b: Vec<&str> = after.lines().collect();
    let mut out = Vec::new();
    out.push(format!("--- {path_label} (before)"));
    out.push(format!("+++ {path_label} (after)"));

    // 超大文件降级为摘要，避免 O(N*M) 内存膨胀
    if a.len() * b.len() > 200_000 {
        out.push(format!(
            "@@ -1,{} +1,{} @@ (file too large for full line diff)",
            a.len(),
            b.len()
        ));
        return out.join("\n");
    }

    let n = a.len();
    let m = b.len();
    let mut dp = vec![vec![0u32; m + 1]; n + 1];
    for i in (0..n).rev() {
        for j in (0..m).rev() {
            dp[i][j] = if a[i] == b[j] {
                dp[i + 1][j + 1] + 1
            } else {
                dp[i + 1][j].max(dp[i][j + 1])
            };
        }
    }

    let mut ops: Vec<(char, &str)> = Vec::new();
    let (mut i, mut j) = (0, 0);
    while i < n && j < m {
        if a[i] == b[j] {
            ops.push((' ', a[i]));
            i += 1;
            j += 1;
        } else if dp[i + 1][j] >= dp[i][j + 1] {
            ops.push(('-', a[i]));
            i += 1;
        } else {
            ops.push(('+', b[j]));
            j += 1;
        }
    }
    while i < n {
        ops.push(('-', a[i]));
        i += 1;
    }
    while j < m {
        ops.push(('+', b[j]));
        j += 1;
    }

    // 仅输出变更行及其前后 2 行上下文
    let mut keep = vec![false; ops.len()];
    for (idx, (tag, _)) in ops.iter().enumerate() {
        if *tag != ' ' {
            let start = idx.saturating_sub(2);
            let end = (idx + 3).min(ops.len());
            for k in &mut keep[start..end] {
                *k = true;
            }
        }
    }
    let mut in_hunk = false;
    for (idx, (tag, line)) in ops.iter().enumerate() {
        if keep[idx] {
            if !in_hunk {
                out.push("@@".into());
                in_hunk = true;
            }
            out.push(format!("{tag}{line}"));
        } else {
            in_hunk = false;
        }
    }
    out.join("\n")
}

fn is_wsl_unc_path(path: &Path) -> bool {
    let lower = path.to_string_lossy().to_ascii_lowercase();
    lower.starts_with(r"\\wsl.localhost\")
        || lower.starts_with(r"\\wsl$\")
        || lower.starts_with("//wsl.localhost/")
        || lower.starts_with("//wsl$/")
}

fn resolve_write_target(path: &Path) -> Result<PathBuf, String> {
    // 若目标本身是符号链接（如 Stow/Chezmoi/Nix dotfiles），将原子替换锚定至真实目标，防止 rename 摧毁软链
    match std::fs::symlink_metadata(path) {
        Ok(meta) if meta.file_type().is_symlink() => {
            if let Ok(canon) = std::fs::canonicalize(path) {
                return Ok(canon);
            }
            let link_target = std::fs::read_link(path)
                .map_err(|e| format!("读取软链目标失败 ({}): {e}", path.display()))?;
            if link_target.is_absolute() {
                Ok(link_target)
            } else if let Some(p) = path.parent() {
                Ok(p.join(link_target))
            } else {
                Ok(link_target)
            }
        }
        _ => Ok(path.to_path_buf()),
    }
}

fn validate_backup_rel_path(root: &Path, rel_path: &str) -> Result<PathBuf, String> {
    let trimmed = rel_path.trim();
    if trimmed.is_empty() || trimmed.contains('\0') || trimmed.contains('\\') {
        return Err("快照相对路径非法".into());
    }
    let rel = Path::new(trimmed);
    if rel.is_absolute() {
        return Err("快照路径不允许为绝对路径".into());
    }
    let mut depth = 0usize;
    for comp in rel.components() {
        match comp {
            std::path::Component::Normal(_) => depth += 1,
            _ => return Err(format!("快照相对路径包含非法跳转段: {trimmed}")),
        }
    }
    if depth == 0 {
        return Err("快照相对路径不能为空".into());
    }
    let full = root.join(rel);
    if let (Ok(canon_root), Ok(canon_full)) =
        (std::fs::canonicalize(root), std::fs::canonicalize(&full))
    {
        if !canon_full.starts_with(&canon_root) {
            return Err("快照备份路径逃逸快照根目录".into());
        }
    }
    Ok(full)
}

/// 原子写入文本文件（保留 dotfiles 符号链接目标、同目录临时文件 + 安全备份替换，Unix 保留或设置 0600 权限）
pub fn write_text_atomic(path: &Path, content: &str, sensitive: bool) -> Result<(), String> {
    let resolved_path = resolve_write_target(path)?;
    let path = resolved_path.as_path();
    let parent = path
        .parent()
        .ok_or_else(|| format!("目标路径缺少父目录: {}", path.display()))?;
    std::fs::create_dir_all(parent).map_err(|e| format!("创建目录失败: {e}"))?;

    let mut rand_bytes = [0u8; 4];
    rand::rngs::OsRng.fill_bytes(&mut rand_bytes);
    let suffix: String = rand_bytes.iter().map(|b| format!("{b:02x}")).collect();
    let file_name = path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("config");
    let tmp = parent.join(format!(".{file_name}.{}.{suffix}.tmp", std::process::id()));

    std::fs::write(&tmp, content.as_bytes()).map_err(|e| format!("写入临时文件失败: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if sensitive {
            let _ = std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600));
        }
    }
    #[cfg(not(unix))]
    let _ = sensitive;

    // 先尝试原子 rename；失败时在 WSL UNC 下回退原地写，Windows 普通盘采用可回滚 .bak-tmp 两段替换
    if let Err(err) = std::fs::rename(&tmp, path) {
        if is_wsl_unc_path(path) {
            let _ = std::fs::remove_file(&tmp);
            std::fs::write(path, content.as_bytes())
                .map_err(|e2| format!("WSL UNC 路径原地写入失败: {err} / {e2}"))?;
            return Ok(());
        }
        #[cfg(windows)]
        {
            if path.exists() {
                let bak_tmp = parent.join(format!(
                    ".{file_name}.{}.{suffix}.bak-tmp",
                    std::process::id()
                ));
                let _ = std::fs::remove_file(&bak_tmp);
                if let Err(bak_err) = std::fs::rename(path, &bak_tmp) {
                    let _ = std::fs::remove_file(&tmp);
                    return Err(format!("备份原文件失败（原文件未受损）: {err} / {bak_err}"));
                }
                if let Err(rep_err) = std::fs::rename(&tmp, path) {
                    let _ = std::fs::rename(&bak_tmp, path);
                    let _ = std::fs::remove_file(&tmp);
                    return Err(format!("替换目标文件失败（已回滚原文件）: {rep_err}"));
                }
                let _ = std::fs::remove_file(&bak_tmp);
                return Ok(());
            }
        }
        let _ = std::fs::remove_file(&tmp);
        return Err(format!("原子替换目标文件失败: {err}"));
    }
    Ok(())
}

/// 在写入 `target_path` 之前创建快照并落库；若目标尚不存在则记录空内容快照（回滚时移除或恢复空）
pub fn capture_snapshot(
    conn: &Connection,
    base_openclaw_dir: &Path,
    app_id: &str,
    target_path: &Path,
    reason: &str,
) -> Result<SnapshotRecord, String> {
    let seg = sanitize_app_segment(app_id);
    let snap_id = new_snapshot_id();
    let app_dir = snapshots_root_in(base_openclaw_dir).join(&seg);
    std::fs::create_dir_all(&app_dir).map_err(|e| format!("创建快照目录失败: {e}"))?;

    let (bytes, existed) = match std::fs::read(target_path) {
        Ok(b) => (b, true),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => (Vec::new(), false),
        Err(e) => return Err(format!("读取原文件创建快照失败: {e}")),
    };

    let sha = if existed {
        sha256_hex(&bytes)
    } else {
        "ABSENT".to_string()
    };
    let rel_path = format!("{seg}/{snap_id}.bak");
    let backup_path = snapshots_root_in(base_openclaw_dir).join(&rel_path);
    std::fs::write(&backup_path, &bytes).map_err(|e| format!("写入快照备份失败: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&backup_path, std::fs::Permissions::from_mode(0o600));
    }

    let record = SnapshotRecord {
        id: snap_id,
        app_id: seg.clone(),
        file_path: target_path.to_string_lossy().into_owned(),
        sha256_before: sha,
        backup_rel_path: rel_path,
        reason: reason.to_string(),
        created_at: chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
    };
    insert_snapshot_conn(conn, &record)?;

    if let Ok(pruned) = prune_old_snapshots_conn(conn, &seg) {
        let root = snapshots_root_in(base_openclaw_dir);
        for old_rel in pruned {
            let _ = std::fs::remove_file(root.join(old_rel));
        }
    }

    Ok(record)
}

/// 一键恢复指定快照（恢复前强保障创建当前态快照并校验路径边界，防止路径逃逸与不可逆破坏）
pub fn restore_snapshot(
    conn: &Connection,
    base_openclaw_dir: &Path,
    snapshot_id: &str,
) -> Result<SnapshotRecord, String> {
    let snap = get_snapshot_conn(conn, snapshot_id)?
        .ok_or_else(|| format!("快照不存在: {snapshot_id}"))?;
    let target = PathBuf::from(&snap.file_path);
    let root = snapshots_root_in(base_openclaw_dir);
    let backup_path = validate_backup_rel_path(&root, &snap.backup_rel_path)?;

    // 恢复前留一份当前现场快照；若创建保护快照失败立即中止，避免不可逆覆盖
    capture_snapshot(
        conn,
        base_openclaw_dir,
        &snap.app_id,
        &target,
        &format!("before-restore:{snapshot_id}"),
    )
    .map_err(|e| format!("恢复前备份当前现场失败，已安全中止恢复: {e}"))?;

    if snap.sha256_before == "ABSENT" {
        if target.exists() {
            std::fs::remove_file(&target).map_err(|e| format!("移除文件以恢复空状态失败: {e}"))?;
        }
        return Ok(snap);
    }

    let bytes = std::fs::read(&backup_path).map_err(|e| format!("读取快照备份文件失败: {e}"))?;
    let actual_sha = sha256_hex(&bytes);
    if actual_sha != snap.sha256_before {
        return Err("快照文件校验和不一致，已取消恢复".into());
    }
    let text =
        String::from_utf8(bytes).map_err(|_| "快照内容非 UTF-8 文本，无法恢复".to_string())?;
    write_text_atomic(&target, &text, true)?;
    Ok(snap)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::switch::db::open_db_at;

    #[test]
    fn snapshot_captures_and_restores_byte_exact() {
        let root = std::env::temp_dir().join(format!(
            "clawpanel-snap-test-{}-{}",
            std::process::id(),
            new_snapshot_id()
        ));
        std::fs::create_dir_all(&root).unwrap();
        let conn = open_db_at(&root).unwrap();

        let target = root.join("sample.toml");
        let original = "# 重要注释\nmodel = \"gpt-4o\"\n";
        std::fs::write(&target, original).unwrap();

        let snap = capture_snapshot(&conn, &root, "codex", &target, "test-apply").unwrap();
        assert_eq!(snap.sha256_before, sha256_hex(original.as_bytes()));

        let modified = "# 重要注释\nmodel = \"o3-mini\"\n";
        let diff = unified_diff("sample.toml", original, modified);
        assert!(diff.contains("-model = \"gpt-4o\""));
        assert!(diff.contains("+model = \"o3-mini\""));

        write_text_atomic(&target, modified, true).unwrap();
        assert_eq!(std::fs::read_to_string(&target).unwrap(), modified);

        restore_snapshot(&conn, &root, &snap.id).unwrap();
        assert_eq!(std::fs::read_to_string(&target).unwrap(), original);

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn atomic_replace_overwrites_safely_and_detects_wsl_unc() {
        let root = std::env::temp_dir().join(format!(
            "clawpanel-snap-replace-{}-{}",
            std::process::id(),
            new_snapshot_id()
        ));
        std::fs::create_dir_all(&root).unwrap();
        let target = root.join("config.json");
        write_text_atomic(&target, "{\"a\":1}\n", true).unwrap();
        write_text_atomic(&target, "{\"a\":2}\n", true).unwrap();
        assert_eq!(std::fs::read_to_string(&target).unwrap(), "{\"a\":2}\n");
        assert!(!root.join("config.json.bak-tmp").exists());
        assert!(is_wsl_unc_path(Path::new(
            r"\\wsl.localhost\Ubuntu\home\user\.claude\settings.json"
        )));
        assert!(is_wsl_unc_path(Path::new(
            r"\\wsl$\Ubuntu\root\.codex\config.toml"
        )));
        assert!(!is_wsl_unc_path(Path::new(
            r"C:\Users\test\.claude\settings.json"
        )));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn redteam_rejects_backup_path_traversal_and_aborts_on_before_restore_failure() {
        let root = std::env::temp_dir().join(format!(
            "clawpanel-snap-redteam-{}-{}",
            std::process::id(),
            new_snapshot_id()
        ));
        std::fs::create_dir_all(&root).unwrap();
        let conn = open_db_at(&root).unwrap();

        let target = root.join("settings.json");
        std::fs::write(&target, "{\"v\":1}\n").unwrap();
        let snap = capture_snapshot(&conn, &root, "claude-code", &target, "apply").unwrap();

        // 1. 校验 backup_rel_path 逃逸被拦截
        let mut evil = snap.clone();
        evil.id = "snap-evil".into();
        evil.backup_rel_path = "../../outside.bak".into();
        crate::commands::switch::db::insert_snapshot_conn(&conn, &evil).unwrap();
        let err = restore_snapshot(&conn, &root, "snap-evil").unwrap_err();
        assert!(err.contains("非法") || err.contains("逃逸"));

        // 2. before-restore 快照失败时必须中止恢复而不改写现有文件
        std::fs::write(&target, "{\"v\":2}\n").unwrap();
        let app_bak_dir = snapshots_root_in(&root).join("claude-code");
        let hold_dir = root.join("hold-bak");
        std::fs::rename(&app_bak_dir, &hold_dir).unwrap();
        std::fs::write(&app_bak_dir, "blocking-file").unwrap();
        let abort_err = restore_snapshot(&conn, &root, &snap.id).unwrap_err();
        assert!(abort_err.contains("中止恢复"));
        assert_eq!(std::fs::read_to_string(&target).unwrap(), "{\"v\":2}\n");

        #[cfg(unix)]
        {
            let real_file = root.join("dotfiles-settings.json");
            let sym_file = root.join("symlink-settings.json");
            std::fs::write(&real_file, "old").unwrap();
            std::os::unix::fs::symlink(&real_file, &sym_file).unwrap();
            write_text_atomic(&sym_file, "new-via-symlink", true).unwrap();
            assert!(std::fs::symlink_metadata(&sym_file)
                .unwrap()
                .file_type()
                .is_symlink());
            assert_eq!(
                std::fs::read_to_string(&real_file).unwrap(),
                "new-via-symlink"
            );
        }

        let _ = std::fs::remove_dir_all(&root);
    }
}
