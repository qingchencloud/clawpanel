//! 应用生命周期管理（Rust 桌面端）：安装 / 升级 / 重装 / 卸载
//!
//! 与 Node 端 `scripts/switch/lifecycle.js` 逐行对等：
//! 1. 包名只来自嵌入的静态 `app-catalog.json`（installPkg），绝不接受调用方传入的任意字符串；
//! 2. 先用纯函数 `build_lifecycle_plan` 生成「步骤清单」，再由执行器逐步运行（测试只验证清单，绝不真装）；
//! 3. 所有生命周期操作经同一把异步锁串行执行，杜绝双击或并发导致的全局目录竞争；
//! 4. 只动包管理器，永不删除用户配置目录（~/.claude、~/.codex、~/.openclaw 等）。

use super::adapters::{
    clear_version_cache, extract_semver, find_binary_in, probe_succeeds,
    read_version_fast_with_timeout,
};
use super::catalog::{find_catalog_app, CatalogApp, InstallMethod};
use regex::Regex;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::OnceLock;
use std::time::Duration;

const OUTPUT_LIMIT: usize = 64 * 1024;
const RUNNER_PROBE_TIMEOUT: Duration = Duration::from_secs(5);
const POST_LIFECYCLE_VERSION_PROBE_TIMEOUT: Duration = Duration::from_secs(10);
const PIP_RUNNERS: [&str; 4] = ["uv", "python3", "python", "py"];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LifecycleAction {
    Install,
    Upgrade,
    Reinstall,
    Uninstall,
}

impl LifecycleAction {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Install => "install",
            Self::Upgrade => "upgrade",
            Self::Reinstall => "reinstall",
            Self::Uninstall => "uninstall",
        }
    }

    fn label(self) -> &'static str {
        match self {
            Self::Install => "安装",
            Self::Upgrade => "升级",
            Self::Reinstall => "重新安装",
            Self::Uninstall => "卸载",
        }
    }
}

/// 单个待执行步骤
/// - `tolerate_failure`：本步失败不中断（如重装前的预卸载）
/// - `only_if_prev_failed`：仅当上一步失败时才执行（如 uv tool upgrade 失败后回退 install --upgrade）
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LifecycleStep {
    pub program: String,
    pub args: Vec<String>,
    pub tolerate_failure: bool,
    pub only_if_prev_failed: bool,
}

#[derive(Debug, Clone)]
pub struct LifecyclePlan {
    pub method: InstallMethod,
    pub package: String,
    pub spec: String,
    pub runner: String,
    pub steps: Vec<LifecycleStep>,
}

/// 单步执行结果
#[derive(Debug, Clone, Default)]
pub struct StepOutcome {
    pub ok: bool,
    pub code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
}

fn step(program: &str, args: &[&str]) -> LifecycleStep {
    LifecycleStep {
        program: program.to_string(),
        args: args.iter().map(|s| s.to_string()).collect(),
        tolerate_failure: false,
        only_if_prev_failed: false,
    }
}

fn tolerated(mut s: LifecycleStep) -> LifecycleStep {
    s.tolerate_failure = true;
    s
}

fn fallback(mut s: LifecycleStep) -> LifecycleStep {
    s.only_if_prev_failed = true;
    s
}

/// 自定义 npm 镜像仅接受 http(s)://主机[:端口][/路径]，拒绝空白、查询串与一切 shell 元字符
pub fn sanitize_npm_registry(raw: &str) -> String {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| {
        Regex::new(r"^https?://[A-Za-z0-9.-]+(:[0-9]{1,5})?(/[A-Za-z0-9._~/-]*)?$")
            .expect("npm 镜像校验正则无效")
    });
    let value = raw.trim();
    if re.is_match(value) {
        value.to_string()
    } else {
        String::new()
    }
}

/// 不支持一键管理时的中文指引（与 Node 端文案一致）
pub fn lifecycle_unsupported_message(meta: &CatalogApp, action: LifecycleAction) -> String {
    let label = action.label();
    let url = meta.download_url.as_str();
    if action == LifecycleAction::Uninstall {
        return format!(
            "{} 不是通过 npm / pip 安装的命令行工具，无法一键卸载：请在系统「设置 → 应用」（Windows）或「应用程序」文件夹（macOS）中卸载",
            meta.name
        );
    }
    if meta.install_method() == InstallMethod::Wizard {
        let suffix = if url.is_empty() {
            String::new()
        } else {
            format!("（官方项目：{url}）")
        };
        return format!(
            "{} 不支持一键{label}，请进入其专属安装向导完成{label}{suffix}",
            meta.name
        );
    }
    format!(
        "{} 不支持一键{label}，请前往官方下载页{label}：{}",
        meta.name,
        if url.is_empty() {
            "暂无官方链接"
        } else {
            url
        }
    )
}

/// 纯函数：把「应用 + 操作 + 环境事实」翻译为待执行的步骤清单
pub fn build_lifecycle_plan(
    meta: &CatalogApp,
    action: LifecycleAction,
    registry: &str,
    pip_runner: &str,
) -> Result<LifecyclePlan, String> {
    use LifecycleAction::*;
    if !meta.can_auto_manage() {
        return Err(lifecycle_unsupported_message(meta, action));
    }
    let method = meta.install_method();
    let pkg = meta
        .install_pkg
        .strip_suffix("@latest")
        .unwrap_or(&meta.install_pkg)
        .to_string();
    let p = pkg.as_str();

    if method == InstallMethod::Npm {
        let spec = format!("{pkg}@latest");
        let reg = sanitize_npm_registry(registry);
        let install = |extra: &[&str]| {
            let mut args = vec!["install", "-g", spec.as_str()];
            args.extend_from_slice(extra);
            if !reg.is_empty() {
                args.extend_from_slice(&["--registry", reg.as_str()]);
            }
            step("npm", &args)
        };
        let steps = match action {
            Install | Upgrade => vec![install(&[])],
            Reinstall => vec![
                tolerated(step("npm", &["uninstall", "-g", p])),
                install(&["--force"]),
            ],
            Uninstall => vec![step("npm", &["uninstall", "-g", p])],
        };
        return Ok(LifecyclePlan {
            method,
            package: pkg.clone(),
            spec,
            runner: "npm".into(),
            steps,
        });
    }

    if pip_runner.is_empty() {
        return Err(format!(
            "未检测到 uv 或 Python 3（python3 / python / py），无法自动{} {pkg}：请先安装 uv 或 Python 3，或参考 {}",
            action.label(),
            if meta.download_url.is_empty() {
                "https://docs.astral.sh/uv/"
            } else {
                meta.download_url.as_str()
            }
        ));
    }
    let steps = if pip_runner == "uv" {
        let py: Vec<&str> = if meta.python_version.is_empty() {
            vec![]
        } else {
            vec!["--python", meta.python_version.as_str()]
        };
        let with_py = |head: &[&str]| {
            let mut args = head.to_vec();
            args.extend_from_slice(&py);
            args.push(p);
            step("uv", &args)
        };
        match action {
            Install => vec![with_py(&["tool", "install", "--upgrade"])],
            Upgrade => vec![
                tolerated(step("uv", &["tool", "upgrade", p])),
                fallback(with_py(&["tool", "install", "--upgrade"])),
            ],
            Reinstall => vec![with_py(&["tool", "install", "--reinstall"])],
            Uninstall => vec![step("uv", &["tool", "uninstall", p])],
        }
    } else {
        let pip = |args: &[&str]| {
            let mut full = vec!["-m", "pip"];
            full.extend_from_slice(args);
            step(pip_runner, &full)
        };
        match action {
            Install | Upgrade => vec![pip(&["install", "--upgrade", p])],
            Reinstall => vec![pip(&["install", "--force-reinstall", "--no-cache-dir", p])],
            Uninstall => vec![pip(&["uninstall", "-y", p])],
        }
    };
    Ok(LifecyclePlan {
        method,
        package: pkg.clone(),
        spec: pkg,
        runner: pip_runner.to_string(),
        steps,
    })
}

/// 按 uv → python3 → python → py 顺序探测可用的 pip 执行器（Python 需确认 pip 模块可用）
pub fn detect_pip_runner() -> String {
    PIP_RUNNERS
        .iter()
        .find(|bin| {
            let args: &[&str] = if **bin == "uv" {
                &["--version"]
            } else {
                &["-m", "pip", "--version"]
            };
            probe_succeeds(bin, args, RUNNER_PROBE_TIMEOUT)
        })
        .map(|s| s.to_string())
        .unwrap_or_default()
}

fn keep_tail(buf: &mut String, chunk: &str) {
    buf.push_str(chunk);
    if buf.len() > OUTPUT_LIMIT {
        let mut cut = buf.len() - OUTPUT_LIMIT;
        while !buf.is_char_boundary(cut) {
            cut += 1;
        }
        buf.drain(..cut);
    }
}

fn tail_chars(s: &str, n: usize) -> String {
    let count = s.chars().count();
    s.chars().skip(count.saturating_sub(n)).collect()
}

/// 真实执行单个步骤；Windows 上 npm 是 npm.cmd，需经 cmd /C 启动（参数均来自静态目录与已校验镜像）
fn run_step(s: &LifecycleStep) -> StepOutcome {
    let mut cmd = if cfg!(windows) && s.program == "npm" {
        let mut c = crate::utils::background_command("cmd");
        c.args(["/C", "npm"]);
        c
    } else {
        crate::utils::background_command(&s.program)
    };
    cmd.args(&s.args)
        .env("PATH", crate::commands::enhanced_path())
        .stdin(Stdio::null());
    crate::commands::apply_proxy_env(&mut cmd);
    match cmd.output() {
        Ok(out) => StepOutcome {
            ok: out.status.success(),
            code: out.status.code(),
            stdout: tail_chars(&String::from_utf8_lossy(&out.stdout), OUTPUT_LIMIT),
            stderr: tail_chars(&String::from_utf8_lossy(&out.stderr), OUTPUT_LIMIT),
        },
        Err(e) => StepOutcome {
            stderr: format!("启动 {} 失败: {e}", s.program),
            ..Default::default()
        },
    }
}

fn env_trimmed(key: &str) -> Option<String> {
    std::env::var(key)
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

/// 隔离环境下（NPM_CONFIG_PREFIX / UV_TOOL_BIN_DIR）优先探测的可执行目录
fn isolated_bin_dirs() -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if let Some(prefix) =
        env_trimmed("NPM_CONFIG_PREFIX").or_else(|| env_trimmed("npm_config_prefix"))
    {
        let prefix = PathBuf::from(prefix);
        dirs.push(if cfg!(windows) {
            prefix
        } else {
            prefix.join("bin")
        });
    }
    if let Some(uv_bin) = env_trimmed("UV_TOOL_BIN_DIR") {
        dirs.push(PathBuf::from(uv_bin));
    }
    dirs
}

/// 操作完成后重新定位可执行文件并读取版本（卸载后若仍能找到，说明系统中还有其它来源的副本）
fn probe_installed_version(meta: &CatalogApp) -> (String, String) {
    if meta.binary.is_empty() {
        return (String::new(), String::new());
    }
    let exts: &[&str] = if cfg!(windows) {
        &[".exe", ".cmd", ".bat"]
    } else {
        &[""]
    };
    let isolated = isolated_bin_dirs().into_iter().find_map(|dir| {
        exts.iter()
            .map(|ext| dir.join(format!("{}{ext}", meta.binary)))
            .find(|p| p.is_file())
            .map(|p| p.to_string_lossy().into_owned())
    });
    let home = env_trimmed("HOME")
        .or_else(|| env_trimmed("USERPROFILE"))
        .map(PathBuf::from)
        .or_else(dirs::home_dir)
        .unwrap_or_default();
    let binary_path = isolated
        .or_else(|| find_binary_in(&meta.binary, Path::new(&home)))
        .unwrap_or_default();
    // 刚完成安装/重装后（尤其是 uv/Python 虚拟环境首次冷启动）--version 耗时常超过 2.5s，此处放宽到 10s
    let raw = if binary_path.is_empty() {
        String::new()
    } else {
        read_version_fast_with_timeout(&binary_path, POST_LIFECYCLE_VERSION_PROBE_TIMEOUT)
    };
    let parsed = extract_semver(&raw, false);
    (binary_path, if parsed.is_empty() { raw } else { parsed })
}

fn describe_failure(action: LifecycleAction, plan: &LifecyclePlan, r: &StepOutcome) -> String {
    let src = if r.stderr.trim().is_empty() {
        r.stdout.trim()
    } else {
        r.stderr.trim()
    };
    let detail = tail_chars(src, 600);
    let code = r.code.map(|c| c.to_string()).unwrap_or_else(|| "?".into());
    let target = if action == LifecycleAction::Uninstall {
        &plan.package
    } else {
        &plan.spec
    };
    let mut msg = format!("{} {target} 失败 (exit {code}): {detail}", action.label());
    // 必须对截断前的完整 stderr/stdout 匹配 PEP 668（Ubuntu/Debian 的完整提示超过 1000 字符，头部标记会被末尾 600 字符切掉）
    let raw_lower = format!("{}\n{}", r.stderr, r.stdout).to_ascii_lowercase();
    if raw_lower.contains("externally-managed-environment") || raw_lower.contains("pep 668") {
        msg.push_str("\n当前系统 Python 禁止全局 pip 安装，建议先安装 uv（https://docs.astral.sh/uv/）后重试");
    }
    msg
}

/// 可注入执行器的核心流程（测试用假执行器验证，绝不真装）
pub(crate) fn execute_lifecycle(
    app_id: &str,
    action: LifecycleAction,
    registry: &str,
    mut run: impl FnMut(&LifecycleStep) -> StepOutcome,
    detect_runner: impl FnOnce() -> String,
    probe: impl FnOnce(&CatalogApp) -> (String, String),
) -> Result<Value, String> {
    let id = app_id.trim();
    let meta = find_catalog_app(id).ok_or_else(|| format!("未知工具: {id}"))?;
    let needs_pip = meta.can_auto_manage() && meta.install_method() == InstallMethod::Pip;
    let runner = if needs_pip {
        detect_runner()
    } else {
        String::new()
    };
    let plan = build_lifecycle_plan(meta, action, registry, &runner)?;

    let mut output = String::new();
    let mut prev_ok = true;
    let mut failure = None;
    for s in &plan.steps {
        if s.only_if_prev_failed && prev_ok {
            continue;
        }
        let r = run(s);
        keep_tail(
            &mut output,
            &format!(
                "$ {} {}\n{}{}\n",
                s.program,
                s.args.join(" "),
                r.stdout,
                r.stderr
            ),
        );
        prev_ok = r.ok;
        if !r.ok && !s.tolerate_failure {
            failure = Some(describe_failure(action, &plan, &r));
            break;
        }
    }
    // 无论成败都清空版本缓存：失败的安装也可能已改动全局目录
    clear_version_cache();
    if let Some(err) = failure {
        return Err(err);
    }
    let (binary_path, version) = probe(meta);
    Ok(json!({
        "ok": true,
        "appId": id,
        "action": action.as_str(),
        "method": plan.method.as_str(),
        "runner": plan.runner,
        "package": plan.package,
        "spec": plan.spec,
        "configPreserved": true,
        "version": version,
        "binaryPath": binary_path,
        "output": tail_chars(&output, 2000),
    }))
}

fn lifecycle_lock() -> &'static tokio::sync::Mutex<()> {
    static LOCK: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| tokio::sync::Mutex::new(()))
}

/// 对外入口：所有生命周期操作串行排队执行；镜像源每次实时读取 ~/.openclaw/npm-registry.txt
pub async fn run_app_lifecycle(app_id: String, action: LifecycleAction) -> Result<Value, String> {
    let _guard = lifecycle_lock().lock().await;
    let registry =
        std::fs::read_to_string(crate::commands::openclaw_dir().join("npm-registry.txt"))
            .unwrap_or_default();
    tokio::task::spawn_blocking(move || {
        execute_lifecycle(
            &app_id,
            action,
            &registry,
            run_step,
            detect_pip_runner,
            probe_installed_version,
        )
    })
    .await
    .map_err(|e| format!("{}任务异常中断: {e}", action.label()))?
}

#[cfg(test)]
mod tests {
    use super::super::catalog::app_catalog;
    use super::*;
    use LifecycleAction::*;

    fn app(id: &str) -> &'static CatalogApp {
        find_catalog_app(id).unwrap()
    }

    fn argv(plan: &LifecyclePlan) -> Vec<String> {
        plan.steps
            .iter()
            .map(|s| format!("{} {}", s.program, s.args.join(" ")))
            .collect()
    }

    fn ok_step() -> StepOutcome {
        StepOutcome {
            ok: true,
            code: Some(0),
            ..Default::default()
        }
    }

    fn fail_step(msg: &str) -> StepOutcome {
        StepOutcome {
            ok: false,
            code: Some(1),
            stderr: msg.into(),
            ..Default::default()
        }
    }

    #[test]
    fn catalog_has_no_dead_end_apps() {
        let npm = [
            ("claude-code", "@anthropic-ai/claude-code"),
            ("codex", "@openai/codex"),
            ("gemini-cli", "@google/gemini-cli"),
            ("qwen-code", "@qwen-code/qwen-code"),
            ("copilot-cli", "@github/copilot"),
            ("openclaw", "openclaw"),
            ("opencode", "opencode-ai"),
            ("pi", "@earendil-works/pi-coding-agent"),
        ];
        assert_eq!(app_catalog().len(), 29);
        for meta in app_catalog() {
            assert!(
                !meta.download_url.is_empty(),
                "{} 缺少 downloadUrl",
                meta.id
            );
            assert_ne!(meta.install_method(), InstallMethod::None, "{}", meta.id);
            let expected_npm = npm.iter().find(|(id, _)| *id == meta.id);
            if let Some((_, pkg)) = expected_npm {
                assert_eq!(meta.install_method(), InstallMethod::Npm);
                assert_eq!(meta.install_pkg, *pkg);
                assert!(meta.can_auto_manage());
            } else if meta.id == "aider" {
                assert_eq!(meta.install_method(), InstallMethod::Pip);
                assert_eq!(meta.install_pkg, "aider-chat");
                assert!(meta.can_auto_manage());
            } else {
                assert!(meta.install_pkg.is_empty(), "{} 不得虚构包名", meta.id);
                assert!(!meta.can_auto_manage());
            }
        }
        assert_eq!(app("hermes").install_method(), InstallMethod::Wizard);
        assert_eq!(
            app("deepseek-harness").install_method(),
            InstallMethod::Wizard
        );
        assert_eq!(app("cursor").install_method(), InstallMethod::Download);
    }

    #[test]
    fn registry_sanitizer_rejects_metacharacters() {
        assert_eq!(
            sanitize_npm_registry(" https://registry.npmmirror.com/ "),
            "https://registry.npmmirror.com/"
        );
        assert_eq!(
            sanitize_npm_registry("http://127.0.0.1:4873"),
            "http://127.0.0.1:4873"
        );
        for bad in [
            "",
            "file:///etc/passwd",
            "https://a.com & calc",
            "https://a.com/|x",
            "https://a.com/?q=1",
            "https://user:pw@a.com",
            "https://a.com/%PATH%",
        ] {
            assert_eq!(sanitize_npm_registry(bad), "", "{bad}");
        }
    }

    #[test]
    fn npm_plans_are_exact() {
        let meta = app("claude-code");
        let reg = "https://registry.npmmirror.com";
        let plan = build_lifecycle_plan(meta, Install, reg, "").unwrap();
        assert_eq!(
            argv(&plan),
            ["npm install -g @anthropic-ai/claude-code@latest --registry https://registry.npmmirror.com"]
        );
        let up = build_lifecycle_plan(meta, Upgrade, "bad url", "").unwrap();
        assert_eq!(
            argv(&up),
            ["npm install -g @anthropic-ai/claude-code@latest"]
        );
        let re = build_lifecycle_plan(meta, Reinstall, "", "").unwrap();
        assert_eq!(
            argv(&re),
            [
                "npm uninstall -g @anthropic-ai/claude-code",
                "npm install -g @anthropic-ai/claude-code@latest --force"
            ]
        );
        assert!(re.steps[0].tolerate_failure);
        assert!(!re.steps[1].tolerate_failure);
        let un = build_lifecycle_plan(meta, Uninstall, reg, "").unwrap();
        assert_eq!(argv(&un), ["npm uninstall -g @anthropic-ai/claude-code"]);
    }

    #[test]
    fn pip_plans_prefer_uv_and_fall_back_to_python() {
        let meta = app("aider");
        let uv = |a| argv(&build_lifecycle_plan(meta, a, "", "uv").unwrap());
        assert_eq!(
            uv(Install),
            ["uv tool install --upgrade --python 3.12 aider-chat"]
        );
        assert_eq!(
            uv(Upgrade),
            [
                "uv tool upgrade aider-chat",
                "uv tool install --upgrade --python 3.12 aider-chat"
            ]
        );
        assert_eq!(
            uv(Reinstall),
            ["uv tool install --reinstall --python 3.12 aider-chat"]
        );
        assert_eq!(uv(Uninstall), ["uv tool uninstall aider-chat"]);
        let up = build_lifecycle_plan(meta, Upgrade, "", "uv").unwrap();
        assert!(up.steps[0].tolerate_failure && up.steps[1].only_if_prev_failed);

        let py = |a| argv(&build_lifecycle_plan(meta, a, "", "python3").unwrap());
        assert_eq!(py(Install), ["python3 -m pip install --upgrade aider-chat"]);
        assert_eq!(py(Upgrade), ["python3 -m pip install --upgrade aider-chat"]);
        assert_eq!(
            py(Reinstall),
            ["python3 -m pip install --force-reinstall --no-cache-dir aider-chat"]
        );
        assert_eq!(py(Uninstall), ["python3 -m pip uninstall -y aider-chat"]);

        let err = build_lifecycle_plan(meta, Install, "", "").unwrap_err();
        assert!(err.contains("未检测到 uv 或 Python 3"), "{err}");
    }

    #[test]
    fn unsupported_apps_get_clear_chinese_guidance() {
        let err = build_lifecycle_plan(app("cursor"), Uninstall, "", "").unwrap_err();
        assert!(
            err.contains("无法一键卸载") && err.contains("设置 → 应用"),
            "{err}"
        );
        let err = build_lifecycle_plan(app("cursor"), Reinstall, "", "").unwrap_err();
        assert!(err.contains("https://cursor.com/downloads"), "{err}");
        let err = build_lifecycle_plan(app("hermes"), Install, "", "").unwrap_err();
        assert!(err.contains("专属安装向导"), "{err}");
        let err = execute_lifecycle(
            "nope",
            Install,
            "",
            |_| ok_step(),
            String::new,
            |_| (String::new(), String::new()),
        )
        .unwrap_err();
        assert_eq!(err, "未知工具: nope");
    }

    #[test]
    fn executor_tolerates_preuninstall_and_reports_result() {
        let mut seen = Vec::new();
        let res = execute_lifecycle(
            "codex",
            Reinstall,
            "",
            |s| {
                seen.push(s.args.join(" "));
                if s.args[0] == "uninstall" {
                    fail_step("not installed")
                } else {
                    ok_step()
                }
            },
            || panic!("npm 应用不应探测 pip"),
            |_| ("/bin/codex".into(), "0.50.0".into()),
        )
        .unwrap();
        assert_eq!(seen.len(), 2);
        assert_eq!(res["action"], "reinstall");
        assert_eq!(res["package"], "@openai/codex");
        assert_eq!(res["configPreserved"], true);
        assert_eq!(res["version"], "0.50.0");
        assert_eq!(res["binaryPath"], "/bin/codex");
    }

    #[test]
    fn executor_aborts_on_required_failure_and_uses_uv_fallback() {
        let err = execute_lifecycle(
            "codex",
            Uninstall,
            "",
            |_| fail_step("EACCES"),
            String::new,
            |_| unreachable!(),
        )
        .unwrap_err();
        assert!(
            err.starts_with("卸载 @openai/codex 失败 (exit 1): EACCES"),
            "{err}"
        );

        let mut calls = 0;
        execute_lifecycle(
            "aider",
            Upgrade,
            "",
            |_| {
                calls += 1;
                ok_step()
            },
            || "uv".into(),
            |_| (String::new(), String::new()),
        )
        .unwrap();
        assert_eq!(calls, 1, "uv tool upgrade 成功时不应执行回退步骤");

        let mut calls = Vec::new();
        execute_lifecycle(
            "aider",
            Upgrade,
            "",
            |s| {
                calls.push(s.args[1].clone());
                if s.args[1] == "upgrade" {
                    fail_step("not installed")
                } else {
                    ok_step()
                }
            },
            || "uv".into(),
            |_| (String::new(), String::new()),
        )
        .unwrap();
        assert_eq!(calls, ["upgrade", "install"]);

        let err = execute_lifecycle(
            "aider",
            Install,
            "",
            |_| fail_step("error: externally-managed-environment"),
            || "python3".into(),
            |_| unreachable!(),
        )
        .unwrap_err();
        assert!(err.contains("建议先安装 uv"), "{err}");

        // 真实 Ubuntu 24.04 PEP 668 完整 stderr（>1019 字符）：头部标记超出末尾 600 字符截断窗口时仍需触发 uv 提示
        let ubuntu_pep668 = concat!(
            "error: externally-managed-environment\n\n",
            "× This environment is externally managed\n",
            "╰─> To install Python packages system-wide, try apt install\n",
            "    python3-xyz, where xyz is the package you are trying to\n",
            "    install.\n    \n",
            "    If you wish to install a non-Debian-packaged Python package,\n",
            "    create a virtual environment using python3 -m venv path/to/venv.\n",
            "    Then use path/to/venv/bin/python and path/to/venv/bin/pip. Make\n",
            "    sure you have python3-full installed.\n    \n",
            "    If you wish to install a non-Debian packaged Python application,\n",
            "    it may be easiest to use pipx install xyz, which will manage a\n",
            "    virtual environment for you. Make sure you have pipx installed.\n    \n",
            "    See /usr/share/doc/python3.12/README.venv for more information.\n\n",
            "note: If you believe this is a mistake, please contact your Python installation or OS distribution provider. You can override this, at the risk of breaking your Python installation or OS distribution provider's OS packages.\n",
            "hint: See PEP 668 for the detailed specification.\n",
        );
        assert!(
            ubuntu_pep668.len() >= 1019,
            "Ubuntu 24.04 PEP 668 样例长度不足: {}",
            ubuntu_pep668.len()
        );
        assert!(
            !tail_chars(ubuntu_pep668.trim(), 600).contains("externally-managed-environment"),
            "末尾 600 字符应已截断头部标记"
        );
        let err = execute_lifecycle(
            "aider",
            Install,
            "",
            |_| fail_step(ubuntu_pep668),
            || "python3".into(),
            |_| unreachable!(),
        )
        .unwrap_err();
        assert!(err.contains("uv") && err.contains("建议先安装 uv"), "{err}");

        // 即使尾部不含 PEP 668 字样，也应基于未截断原文识别头部的 externally-managed-environment
        let head_only = format!("error: externally-managed-environment\n{}", "x".repeat(750));
        let err = execute_lifecycle(
            "aider",
            Install,
            "",
            |_| fail_step(&head_only),
            || "python3".into(),
            |_| unreachable!(),
        )
        .unwrap_err();
        assert!(err.contains("uv") && err.contains("建议先安装 uv"), "{err}");
    }

    #[tokio::test]
    async fn status_flags_and_pypi_update_check() {
        use super::super::adapters::{check_app_update_in, detect_all_apps_in};
        use super::super::db::open_db_at;
        use axum::{routing::get, Router};
        use std::net::Ipv4Addr;
        use tokio::net::TcpListener;

        let home = std::env::temp_dir().join(format!(
            "clawpanel-rs-lifecycle-{}",
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(1)
        ));
        let openclaw_dir = home.join(".openclaw");
        std::fs::create_dir_all(&openclaw_dir).unwrap();
        let conn = open_db_at(&openclaw_dir).unwrap();
        let apps = detect_all_apps_in(&conn, &home, &openclaw_dir, false).unwrap();
        drop(conn);
        let get_app = |id: &str| apps.iter().find(|a| a["id"] == id).unwrap().clone();
        for key in [
            "canAutoInstall",
            "canAutoUpgrade",
            "canAutoReinstall",
            "canAutoUninstall",
        ] {
            assert_eq!(get_app("claude-code")[key], true, "{key}");
            assert_eq!(get_app("aider")[key], true, "{key}");
            assert_eq!(get_app("cursor")[key], false, "{key}");
            assert_eq!(get_app("hermes")[key], false, "{key}");
        }
        assert_eq!(get_app("aider")["installMethod"], "pip");
        assert_eq!(get_app("hermes")["installMethod"], "wizard");
        assert_eq!(
            get_app("cursor")["downloadUrl"],
            "https://cursor.com/downloads"
        );
        assert!(apps.iter().all(|a| a["downloadUrl"] != ""));

        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let router = Router::new().route(
            "/pypi/aider-chat/json",
            get(|| async { axum::Json(json!({ "info": { "version": "0.86.1" } })) }),
        );
        tokio::spawn(async move {
            let _ = axum::serve(listener, router).await;
        });
        let upd = check_app_update_in(
            Some(&openclaw_dir),
            &home,
            "aider".into(),
            Some("aider 0.80.0".into()),
            Some(format!("http://127.0.0.1:{port}/")),
        )
        .await
        .unwrap();
        assert_eq!(upd["latestVersion"], "0.86.1");
        assert_eq!(upd["currentVersion"], "0.80.0");
        assert_eq!(upd["hasUpdate"], true);
        assert_eq!(upd["installMethod"], "pip");
        assert_eq!(upd["canAutoUpgrade"], true);
        assert_eq!(upd["packageName"], "aider-chat");
        let _ = std::fs::remove_dir_all(&home);
    }
}
