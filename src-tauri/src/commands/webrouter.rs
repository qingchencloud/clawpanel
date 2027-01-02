//! WebRouter 搜索：免 API Key，通过 uv 运行开源的 WebRouter CLI。
//! 子进程只拿到白名单内的环境变量，本机为其他工具设置的 API Key 不会传入。
//! Web 模式对应实现见 scripts/webrouter-search.js，两边需保持一致。

use std::ffi::OsString;
use std::time::Duration;

const WEBROUTER_PACKAGE: &str = "webrouter==0.19.0";
/// 首次运行需要下载 WebRouter，超时按这种情况预留
const WEBROUTER_TIMEOUT: Duration = Duration::from_secs(60);
const MAX_RESULTS: usize = 10;
const MAX_SNIPPET_CHARS: usize = 1000;

const ENV_ALLOWLIST: &[&str] = &[
    "PATH",
    "PATHEXT",
    "HOME",
    "USERPROFILE",
    "TMPDIR",
    "TEMP",
    "TMP",
    "LANG",
    "LC_ALL",
    "SYSTEMROOT",
    "LOCALAPPDATA",
    "APPDATA",
    "XDG_CACHE_HOME",
    "XDG_DATA_HOME",
    "UV_CACHE_DIR",
    "UV_PYTHON_INSTALL_DIR",
    "UV_INDEX_URL",
    "UV_EXTRA_INDEX_URL",
    "UV_DEFAULT_INDEX",
    "UV_INDEX",
    "UV_NATIVE_TLS",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "NO_PROXY",
    "http_proxy",
    "https_proxy",
    "all_proxy",
    "no_proxy",
];

/// 查询词放在 -- 之后，以 - 开头的查询不会被当成参数
fn webrouter_args(query: &str, max_results: usize) -> Vec<String> {
    let count = max_results.clamp(1, MAX_RESULTS).to_string();
    [
        "tool",
        "run",
        "--python",
        ">=3.11",
        "--from",
        WEBROUTER_PACKAGE,
        "webrouter",
        "search",
        "-n",
        &count,
        "--no-data-apis",
        "--timeout",
        "30",
        "--",
        query,
    ]
    .iter()
    .map(|arg| arg.to_string())
    .collect()
}

/// Windows 环境变量名不区分大小写（如 Path、SystemRoot），统一按大写匹配。
/// 跳过不是有效 Unicode 的变量：std::env::vars() 遇到它们会 panic
fn webrouter_env(
    vars: impl IntoIterator<Item = (OsString, OsString)>,
    windows: bool,
) -> Vec<(String, String)> {
    let mut env: Vec<(String, String)> = Vec::new();
    for (name, value) in vars {
        let (Ok(name), Ok(value)) = (name.into_string(), value.into_string()) else {
            continue;
        };
        let key = if windows {
            name.to_ascii_uppercase()
        } else {
            name.clone()
        };
        if !ENV_ALLOWLIST.contains(&key.as_str()) {
            continue;
        }
        match env.iter_mut().find(|(existing, _)| *existing == key) {
            Some(entry) if name == key => entry.1 = value,
            Some(_) => {}
            None => env.push((key, value)),
        }
    }
    env
}

fn is_http_url(url: &str) -> bool {
    let lower = url.to_ascii_lowercase();
    lower
        .strip_prefix("https://")
        .or_else(|| lower.strip_prefix("http://"))
        .is_some_and(|host| !host.is_empty() && !host.starts_with('/'))
}

/// 解析 CLI 输出，返回（标题、链接、摘要），只保留 http(s) 链接
fn parse_results(
    stdout: &[u8],
    max_results: usize,
) -> Result<Vec<(String, String, String)>, String> {
    let parsed: serde_json::Value =
        serde_json::from_slice(stdout).map_err(|_| "WebRouter 返回了无法解析的结果".to_string())?;
    let items = parsed["results"].as_array().cloned().unwrap_or_default();
    let field = |item: &serde_json::Value, key: &str| {
        item[key]
            .as_str()
            .unwrap_or_default()
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
    };
    Ok(items
        .iter()
        .filter_map(|item| {
            let url = field(item, "url");
            if !is_http_url(&url) {
                return None;
            }
            let title = Some(field(item, "title"))
                .filter(|title| !title.is_empty())
                .unwrap_or_else(|| url.clone());
            let snippet = Some(field(item, "content"))
                .filter(|content| !content.is_empty())
                .unwrap_or_else(|| field(item, "description"));
            Some((
                title,
                url,
                snippet.chars().take(MAX_SNIPPET_CHARS).collect(),
            ))
        })
        .take(max_results.clamp(1, MAX_RESULTS))
        .collect())
}

/// 执行一次搜索。只返回固定文案，不把子进程的 stderr 带进对话
pub(super) async fn search(
    query: &str,
    max_results: usize,
) -> Result<Vec<(String, String, String)>, String> {
    let mut command = tokio::process::Command::new("uv");
    command
        .args(webrouter_args(query, max_results))
        .env_clear()
        .envs(webrouter_env(std::env::vars_os(), cfg!(windows)))
        .current_dir(std::env::temp_dir())
        .stdin(std::process::Stdio::null())
        .kill_on_drop(true);
    super::hermes::apply_uv_runtime_env(&mut command);
    super::apply_proxy_env_tokio(&mut command);
    #[cfg(target_os = "windows")]
    command.creation_flags(0x08000000);

    let output = match tokio::time::timeout(WEBROUTER_TIMEOUT, command.output()).await {
        Err(_) => return Err("WebRouter 搜索超时".into()),
        Ok(Err(e)) if e.kind() == std::io::ErrorKind::NotFound => {
            return Err("WebRouter 需要 uv，请先安装：https://docs.astral.sh/uv/".into())
        }
        Ok(Err(_)) => return Err("WebRouter 无法启动".into()),
        Ok(Ok(output)) => output,
    };
    if !output.status.success() {
        return Err("WebRouter 搜索失败".into());
    }
    parse_results(&output.stdout, max_results)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pairs(items: &[(&str, &str)]) -> Vec<(String, String)> {
        items
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect()
    }

    fn os_pairs(items: &[(&str, &str)]) -> Vec<(OsString, OsString)> {
        items.iter().map(|(k, v)| (k.into(), v.into())).collect()
    }

    #[test]
    fn webrouter_query_goes_after_separator_and_results_are_capped() {
        let args = webrouter_args("-rf docker", 3);
        assert_eq!(args[args.len() - 2..], ["--", "-rf docker"]);
        assert!(args.contains(&"webrouter==0.19.0".to_string()));
        assert_eq!(args[9], "3");
        assert_eq!(webrouter_args("q", 50)[9], "10");
        assert_eq!(webrouter_args("q", 0)[9], "1");
    }

    #[test]
    fn webrouter_env_drops_api_keys() {
        let vars = os_pairs(&[
            ("PATH", "/usr/bin"),
            ("TAVILY_API_KEY", "secret"),
            ("OPENAI_API_KEY", "secret"),
            ("https_proxy", "http://127.0.0.1:8080"),
            ("Path", "ignored-off-windows"),
        ]);
        assert_eq!(
            webrouter_env(vars, false),
            pairs(&[
                ("PATH", "/usr/bin"),
                ("https_proxy", "http://127.0.0.1:8080")
            ])
        );
    }

    #[test]
    fn webrouter_env_matches_windows_names_in_any_case() {
        let vars = os_pairs(&[
            ("Path", "C:\\bin"),
            ("temp", "C:\\a"),
            ("TEMP", "C:\\b"),
            ("tavily_api_key", "secret"),
        ]);
        assert_eq!(
            webrouter_env(vars, true),
            pairs(&[("PATH", "C:\\bin"), ("TEMP", "C:\\b")])
        );
    }

    #[cfg(unix)]
    #[test]
    fn webrouter_env_skips_non_unicode_variables() {
        use std::os::unix::ffi::OsStringExt;
        let bad = || OsString::from_vec(vec![0x66, 0xff]);
        let mut vars = vec![(bad(), "x".into()), ("HOME".into(), bad())];
        vars.extend(os_pairs(&[("PATH", "/usr/bin")]));
        assert_eq!(webrouter_env(vars, false), pairs(&[("PATH", "/usr/bin")]));
    }

    #[test]
    fn webrouter_results_keep_only_http_links() {
        let body = br#"{"results": [
            {"url": "https://go.dev/blog", "title": "Go", "description": "Short.", "content": "Long\n text."},
            {"url": "javascript:alert(1)", "title": "Bad"},
            {"url": "https:///no-host", "title": "Bad"},
            {"url": "https://go.dev/doc", "title": "", "description": "Only description.", "content": ""},
            {"url": "https://example.com", "title": "Over the limit"}
        ]}"#;
        let results = parse_results(body, 2).unwrap();
        assert_eq!(results.len(), 2);
        assert_eq!(results[0].2, "Long text.");
        assert_eq!(results[1].0, "https://go.dev/doc");
        assert_eq!(results[1].2, "Only description.");
        assert!(parse_results(b"not json", 5).is_err());
    }
}
