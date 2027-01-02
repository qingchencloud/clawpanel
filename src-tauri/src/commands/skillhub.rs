//! SkillHub SDK — 纯 HTTP + zip 操作，不依赖 Tauri 框架。
//! 供 skills.rs 与 switch/skills_hub.rs 调用。

use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

const COS_BASE: &str = "https://skillhub-1388575217.cos.ap-guangzhou.myqcloud.com";
const API_BASE: &str = "https://lightmake.site/api/v1";
const INDEX_TTL: Duration = Duration::from_secs(600); // 10 分钟缓存
const MAX_ZIP_COMPRESSED_BYTES: usize = 25 * 1024 * 1024;
const MAX_ZIP_UNCOMPRESSED_BYTES: u64 = 50 * 1024 * 1024;
const MAX_ZIP_FILES: usize = 2000;

// ── 数据结构 ──────────────────────────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SkillHubItem {
    pub slug: String,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default, alias = "displayName")]
    pub display_name: Option<String>,
    #[serde(default)]
    pub summary: Option<String>,
    #[serde(default)]
    pub version: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub author: Option<String>,
    #[serde(default)]
    pub tags: Option<Vec<String>>,
    #[serde(default)]
    pub categories: Option<Vec<String>>,
    #[serde(default)]
    pub homepage: Option<String>,
    #[serde(default)]
    pub downloads: Option<u64>,
    #[serde(default)]
    pub stars: Option<u64>,
}

#[derive(Debug, Deserialize)]
struct SearchResponse {
    #[serde(default)]
    results: Vec<SkillHubItem>,
}

#[derive(Debug, Deserialize)]
struct IndexResponse {
    #[serde(default)]
    skills: Vec<SkillHubItem>,
}

// ── 全量索引缓存 ──────────────────────────────────────────

static INDEX_CACHE: Mutex<Option<(Instant, Vec<SkillHubItem>)>> = Mutex::new(None);

// ── HTTP 客户端 ──────────────────────────────────────────

/// 优先遵循 Switch Hub `switch.db` 中的全局出站代理配置；未启用时回退到面板默认代理策略
fn client() -> Result<reqwest::Client, String> {
    if let Ok(conn) = super::switch::db::open_default_db() {
        if let Ok(cfg) = super::switch::db::get_outbound_proxy_conn(&conn) {
            let enabled = cfg
                .get("enabled")
                .and_then(serde_json::Value::as_bool)
                .unwrap_or(false);
            let url = cfg
                .get("url")
                .and_then(serde_json::Value::as_str)
                .unwrap_or("")
                .trim()
                .to_string();
            if enabled && !url.is_empty() {
                if url.starts_with("socks5://") || url.starts_with("socks5h://") {
                    return Err(
                        "桌面端 Rust 传输层当前原生支持 http:// 与 https:// 出站代理；若使用 Clash/V2Ray 请填写其 HTTP 代理端口（如 http://127.0.0.1:7890）"
                            .into(),
                    );
                }
                let mut proxy =
                    reqwest::Proxy::all(&url).map_err(|e| format!("出站代理地址无效: {e}"))?;
                if let Some(no_proxy) = cfg
                    .get("noProxy")
                    .and_then(serde_json::Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    proxy = proxy.no_proxy(reqwest::NoProxy::from_string(no_proxy));
                }
                return reqwest::Client::builder()
                    .connect_timeout(Duration::from_secs(12))
                    .timeout(Duration::from_secs(30))
                    .user_agent("ClawPanel-SkillHub/1.0")
                    .gzip(true)
                    .brotli(true)
                    .deflate(true)
                    .proxy(proxy)
                    .build()
                    .map_err(|e| format!("构建 SkillHub HTTP 客户端失败: {e}"));
            }
        }
    }
    super::build_http_client(Duration::from_secs(30), Some("ClawPanel-SkillHub/1.0"))
}

// ── 公开接口 ──────────────────────────────────────────────

/// 搜索 SkillHub
pub async fn search(query: &str, limit: u32) -> Result<Vec<SkillHubItem>, String> {
    let q = query.trim();
    if q.is_empty() {
        return Ok(vec![]);
    }
    let url = format!(
        "{}/search?q={}&limit={}",
        API_BASE,
        urlencoding::encode(q),
        limit
    );
    let resp = client()?
        .get(&url)
        .send()
        .await
        .map_err(|e| format!("SkillHub 搜索请求失败: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("SkillHub 搜索失败: HTTP {}", resp.status()));
    }
    let data: SearchResponse = resp
        .json()
        .await
        .map_err(|e| format!("SkillHub 搜索结果解析失败: {e}"))?;
    Ok(data.results)
}

/// 拉取全量索引（带 10 分钟内存缓存）
pub async fn fetch_index() -> Result<Vec<SkillHubItem>, String> {
    // 命中缓存
    if let Ok(guard) = INDEX_CACHE.lock() {
        if let Some((ts, ref items)) = *guard {
            if ts.elapsed() < INDEX_TTL {
                return Ok(items.clone());
            }
        }
    }
    // 拉取远程索引
    let url = format!("{}/skills.json", COS_BASE);
    let resp = client()?
        .get(&url)
        .send()
        .await
        .map_err(|e| format!("拉取技能索引失败: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("拉取技能索引失败: HTTP {}", resp.status()));
    }
    let data: IndexResponse = resp
        .json()
        .await
        .map_err(|e| format!("解析技能索引失败: {e}"))?;
    let items = data.skills;
    // 写入缓存
    if let Ok(mut guard) = INDEX_CACHE.lock() {
        *guard = Some((Instant::now(), items.clone()));
    }
    Ok(items)
}

/// 流式读取 HTTP 响应体并强制执行字节上限，拒绝先整包读入内存再校验导致的 OOM
async fn read_response_bytes_limited(
    mut resp: reqwest::Response,
    max_bytes: usize,
    label: &str,
) -> Result<Vec<u8>, String> {
    if let Some(len) = resp.content_length() {
        if len > max_bytes as u64 {
            return Err(format!(
                "{label} 大小 ({len} 字节) 超过 {}MB 安全上限",
                max_bytes / (1024 * 1024)
            ));
        }
    }
    let initial_cap = resp
        .content_length()
        .map(|n| (n as usize).min(max_bytes).min(1024 * 1024))
        .unwrap_or(0);
    let mut out = Vec::with_capacity(initial_cap);
    while let Some(chunk) = resp
        .chunk()
        .await
        .map_err(|e| format!("{label} 流式读取失败: {e}"))?
    {
        if out.len().saturating_add(chunk.len()) > max_bytes {
            return Err(format!(
                "{label} 响应体积超过 {}MB 安全上限，已中止下载",
                max_bytes / (1024 * 1024)
            ));
        }
        out.extend_from_slice(&chunk);
    }
    Ok(out)
}

/// 下载 Skill zip（COS 镜像优先，回退主站 API；流式限制 <= 25MB）
pub async fn download_zip(slug: &str) -> Result<Vec<u8>, String> {
    let c = client()?;
    // 1. 优先 COS 镜像（国内 CDN）
    let cos_url = format!("{}/skills/{}.zip", COS_BASE, urlencoding::encode(slug));
    if let Ok(resp) = c.get(&cos_url).send().await {
        if resp.status().is_success() {
            return read_response_bytes_limited(resp, MAX_ZIP_COMPRESSED_BYTES, "COS 技能包").await;
        }
    }
    // 2. 回退主站 API
    let api_url = format!("{}/download?slug={}", API_BASE, urlencoding::encode(slug));
    let resp = c
        .get(&api_url)
        .send()
        .await
        .map_err(|e| format!("主站下载请求失败: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("下载失败: HTTP {}", resp.status()));
    }
    read_response_bytes_limited(resp, MAX_ZIP_COMPRESSED_BYTES, "SkillHub 技能包").await
}

/// 下载并安装 Skill：zip → 解压到 skills_dir/{slug}/
pub async fn install(slug: &str, skills_dir: &Path) -> Result<PathBuf, String> {
    validate_slug(slug)?;
    let target_dir = skills_dir.join(slug);
    let zip_bytes = download_zip(slug).await?;
    extract_zip(&zip_bytes, &target_dir)?;
    Ok(target_dir)
}

// ── 内部工具 ──────────────────────────────────────────────

/// 校验 slug 安全性
fn validate_slug(slug: &str) -> Result<(), String> {
    if slug.is_empty() {
        return Err("Skill slug 不能为空".into());
    }
    if slug.contains("..") || slug.contains('/') || slug.contains('\\') {
        return Err(format!("无效的 Skill slug: {slug}"));
    }
    Ok(())
}

/// 将 zip 字节安全解压到临时目录并原子替换到目标目录（防路径穿越、symlink 与 Zip-Bomb）
fn extract_zip(zip_bytes: &[u8], target_dir: &Path) -> Result<(), String> {
    use std::io::{Cursor, Read as _};
    use zip::ZipArchive;

    let reader = Cursor::new(zip_bytes);
    let mut archive = ZipArchive::new(reader).map_err(|e| format!("打开 zip 失败: {e}"))?;
    if archive.len() > MAX_ZIP_FILES {
        return Err(format!("ZIP 文件数量超过 {MAX_ZIP_FILES} 安全上限"));
    }

    // 收集所有文件名，检测是否都在同一个顶层目录下（常见的 zip 打包方式）
    let names = archive
        .file_names()
        .map(|name| name.map(|name| name.into_owned()))
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("zip 条目名称无效: {e}"))?;
    let strip_prefix = detect_single_root_dir(&names);

    let parent_dir = target_dir
        .parent()
        .ok_or_else(|| "无效的目标 Skills 目录".to_string())?;
    std::fs::create_dir_all(parent_dir).map_err(|e| format!("创建目录失败: {e}"))?;
    let dir_name = target_dir
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("skill");
    let staging_dir = parent_dir.join(format!(
        ".tmp-skillhub-{dir_name}-{}-{}",
        std::process::id(),
        chrono::Utc::now().timestamp_millis()
    ));
    std::fs::create_dir_all(&staging_dir).map_err(|e| format!("创建临时解压目录失败: {e}"))?;

    let res: Result<(), String> = (|| {
        let mut total_uncompressed: u64 = 0;
        for i in 0..archive.len() {
            let mut file = archive
                .by_index(i)
                .map_err(|e| format!("读取 zip 条目失败: {e}"))?;

            if file.is_symlink() || file.unix_mode().is_some_and(|m| (m & 0o170000) == 0o120000) {
                return Err("ZIP 包含符号链接条目，已拒绝导入".into());
            }

            let raw_name = file
                .name()
                .map_err(|e| format!("zip 条目名称无效: {e}"))?
                .into_owned();
            // 安全检查：防止路径穿越
            if file.enclosed_name().is_none() || raw_name.contains("..") {
                return Err("ZIP 包含非法路径穿越条目，已拒绝导入".into());
            }

            // 如果 zip 内有单一根目录，剥掉它
            let relative = if let Some(ref prefix) = strip_prefix {
                match raw_name.strip_prefix(prefix.as_str()) {
                    Some(rest) if !rest.is_empty() => rest,
                    _ => continue,
                }
            } else {
                raw_name.as_str()
            };

            if relative.is_empty()
                || !Path::new(relative)
                    .components()
                    .all(|part| matches!(part, std::path::Component::Normal(_)))
            {
                return Err("ZIP 包含非法路径条目，已拒绝导入".into());
            }

            let out_path = staging_dir.join(relative);
            if file.is_dir() {
                std::fs::create_dir_all(&out_path).map_err(|e| e.to_string())?;
            } else {
                let remaining = MAX_ZIP_UNCOMPRESSED_BYTES.saturating_sub(total_uncompressed);
                if file.size() > remaining {
                    return Err("ZIP 解压后总大小超过 50MB 安全上限（疑似 Zip-Bomb）".into());
                }
                if let Some(parent) = out_path.parent() {
                    std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
                }
                let mut outfile = std::fs::File::create(&out_path)
                    .map_err(|e| format!("创建文件失败 {relative}: {e}"))?;
                let mut limited = (&mut file).take(remaining + 1);
                let written = std::io::copy(&mut limited, &mut outfile)
                    .map_err(|e| format!("写入文件失败 {relative}: {e}"))?;
                if written > remaining {
                    return Err("ZIP 解压后总大小超过 50MB 安全上限（疑似 Zip-Bomb）".into());
                }
                total_uncompressed += written;
            }
        }
        Ok(())
    })();

    if let Err(err) = res {
        let _ = std::fs::remove_dir_all(&staging_dir);
        return Err(err);
    }

    if target_dir.exists() {
        let backup_dir = parent_dir.join(format!(
            ".tmp-skillhub-bak-{dir_name}-{}-{}",
            std::process::id(),
            chrono::Utc::now().timestamp_millis()
        ));
        std::fs::rename(target_dir, &backup_dir).map_err(|e| format!("备份旧目录失败: {e}"))?;
        if let Err(err) = std::fs::rename(&staging_dir, target_dir) {
            let _ = std::fs::rename(&backup_dir, target_dir);
            let _ = std::fs::remove_dir_all(&staging_dir);
            return Err(format!("替换目标目录失败: {err}"));
        }
        let _ = std::fs::remove_dir_all(&backup_dir);
    } else if let Err(err) = std::fs::rename(&staging_dir, target_dir) {
        let _ = std::fs::remove_dir_all(&staging_dir);
        return Err(format!("落地目标目录失败: {err}"));
    }
    Ok(())
}

/// 检测 zip 是否有单一顶层目录（如 `skill-name/...`），返回要剥掉的前缀
fn detect_single_root_dir(names: &[String]) -> Option<String> {
    let (root, _) = names.first()?.split_once('/')?;
    if root.is_empty() {
        return None;
    }
    let prefix = format!("{root}/");
    names
        .iter()
        .all(|name| name.starts_with(&prefix))
        .then_some(prefix)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extract_zip_rejects_zip_bomb_and_symlink_preserving_existing_dir() {
        let tmp = std::env::temp_dir().join(format!("cp-skillhub-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp);
        let target = tmp.join("demo");
        std::fs::create_dir_all(&target).unwrap();
        std::fs::write(target.join("KEEP.txt"), "keep").unwrap();

        // 1. 构造真实 symlink 条目的 ZIP，验证拒绝导入且保留原目录
        let mut cursor = std::io::Cursor::new(Vec::new());
        {
            let mut zw = zip::ZipWriter::new(&mut cursor);
            let opts = zip::write::SimpleFileOptions::default()
                .compression_method(zip::CompressionMethod::Stored);
            zw.add_symlink("evil-link", "/etc/passwd", opts).unwrap();
            zw.finish().unwrap();
        }
        let err = extract_zip(cursor.get_ref(), &target).unwrap_err();
        assert!(err.contains("符号链接"), "unexpected error: {err}");
        assert!(target.join("KEEP.txt").is_file());

        // 2. 构造超过 50MB 的压缩炸弹（Deflate），验证在解压阶段拦截且不破坏原目录
        let mut bomb_cur = std::io::Cursor::new(Vec::new());
        {
            use std::io::Write as _;
            let mut zw = zip::ZipWriter::new(&mut bomb_cur);
            let opts = zip::write::SimpleFileOptions::default()
                .compression_method(zip::CompressionMethod::Deflated);
            zw.start_file("SKILL.md", opts).unwrap();
            let chunk = vec![b'A'; 1024 * 1024];
            for _ in 0..55 {
                zw.write_all(&chunk).unwrap();
            }
            zw.finish().unwrap();
        }
        let bomb_err = extract_zip(bomb_cur.get_ref(), &target).unwrap_err();
        assert!(bomb_err.contains("50MB"), "unexpected error: {bomb_err}");
        assert!(target.join("KEEP.txt").is_file());

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn download_zip_enforces_25mb_streaming_cap() {
        use std::io::{Read as _, Write as _};
        use std::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let handle = std::thread::spawn(move || {
            if let Ok((mut stream, _)) = listener.accept() {
                let mut req_buf = [0u8; 1024];
                let _ = stream.read(&mut req_buf);
                let header = format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    26 * 1024 * 1024
                );
                let _ = stream.write_all(header.as_bytes());
            }
        });

        let rt = tokio::runtime::Runtime::new().unwrap();
        let err = rt.block_on(async {
            let client = reqwest::Client::new();
            let resp = client
                .get(format!("http://{addr}/big.zip"))
                .send()
                .await
                .unwrap();
            read_response_bytes_limited(resp, MAX_ZIP_COMPRESSED_BYTES, "测试压缩包")
                .await
                .unwrap_err()
        });
        assert!(err.contains("25MB"));
        let _ = handle.join();
    }
}
