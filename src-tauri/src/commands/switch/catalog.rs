//! 共享声明式应用目录与跨平台路径解析器（Rust 桌面端）
//!
//! 直接嵌入 `scripts/switch/app-catalog.json` 作为唯一真相源，
//! 与 Node 端 `scripts/switch/catalog.js` 保持 100% 路径和能力一致。

use super::db::AppPreferenceRecord;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

const CATALOG_JSON: &str = include_str!("../../../../scripts/switch/app-catalog.json");

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppCapabilities {
    #[serde(default)]
    pub provider: bool,
    #[serde(default)]
    pub mcp: bool,
    #[serde(default)]
    pub prompt: bool,
    #[serde(default)]
    pub skills: bool,
    #[serde(default)]
    pub sessions: bool,
    #[serde(default)]
    pub version_manage: bool,
    #[serde(default)]
    pub launchable: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppEdition {
    pub id: String,
    pub label: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogApp {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub glyph: String,
    pub kind: String,
    #[serde(default = "default_tier")]
    pub tier: u8,
    pub native_protocol: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub binary: String,
    #[serde(default)]
    pub install_method: String,
    #[serde(default)]
    pub install_pkg: String,
    /// 仅 pip 应用使用：uv 安装时固定的 Python 版本（如 aider-chat 仅支持 3.12 及以下）
    #[serde(default)]
    pub python_version: String,
    #[serde(default)]
    pub deep_route: String,
    #[serde(default)]
    pub setup_route: String,
    #[serde(default)]
    pub download_url: String,
    pub capabilities: AppCapabilities,
    #[serde(default)]
    pub mcp_format: String,
    #[serde(default)]
    pub editions: Vec<AppEdition>,
    #[serde(default = "default_true")]
    pub default_visible: bool,
}

/// 应用的安装方式：`npm` / `pip` 可一键自动管理，`wizard` / `download` 需引导用户
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InstallMethod {
    Npm,
    Pip,
    Wizard,
    Download,
    None,
}

impl InstallMethod {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Npm => "npm",
            Self::Pip => "pip",
            Self::Wizard => "wizard",
            Self::Download => "download",
            Self::None => "",
        }
    }
}

impl CatalogApp {
    /// 显式 installMethod 优先；缺省时按 installPkg → setupRoute → downloadUrl 推导（与 Node 端一致）
    pub fn install_method(&self) -> InstallMethod {
        match self.install_method.trim() {
            "npm" => return InstallMethod::Npm,
            "pip" => return InstallMethod::Pip,
            "wizard" => return InstallMethod::Wizard,
            "download" => return InstallMethod::Download,
            _ => {}
        }
        if !self.install_pkg.is_empty() {
            InstallMethod::Npm
        } else if !self.setup_route.is_empty() {
            InstallMethod::Wizard
        } else if !self.download_url.is_empty() {
            InstallMethod::Download
        } else {
            InstallMethod::None
        }
    }

    /// 是否可由本程序一键安装 / 升级 / 重装 / 卸载：必须是 npm 或 pip 且声明了真实包名
    pub fn can_auto_manage(&self) -> bool {
        !self.install_pkg.is_empty()
            && matches!(
                self.install_method(),
                InstallMethod::Npm | InstallMethod::Pip
            )
    }

    /// 应用生命周期能力位（switch_apps_status 每一项都携带，Node 端 appLifecycleFlags 同名同值）
    pub fn lifecycle_flags(&self) -> serde_json::Value {
        let auto = self.can_auto_manage();
        serde_json::json!({
            "installMethod": self.install_method().as_str(),
            "downloadUrl": self.download_url,
            "canAutoInstall": auto,
            "canAutoUpgrade": auto,
            "canAutoReinstall": auto,
            "canAutoUninstall": auto,
        })
    }
}

fn default_tier() -> u8 {
    1
}
fn default_true() -> bool {
    true
}

#[derive(Debug, Deserialize)]
struct CatalogDoc {
    apps: Vec<CatalogApp>,
}

static CATALOG_CACHE: OnceLock<Vec<CatalogApp>> = OnceLock::new();

pub fn app_catalog() -> &'static [CatalogApp] {
    CATALOG_CACHE
        .get_or_init(|| {
            let doc: CatalogDoc = serde_json::from_str(CATALOG_JSON)
                .expect("scripts/switch/app-catalog.json 解析失败");
            doc.apps
        })
        .as_slice()
}

/// 将历史品牌 ID 静默映射到 2027 规范 ID（保证旧 switch.db 记录零丢失）
pub fn canonical_app_id(raw_id: &str) -> &str {
    match raw_id.trim() {
        "cursor" => "grok-build",
        "windsurf" => "devin-desktop",
        other => other,
    }
}

/// 返回某个规范 ID 对应的历史别名列表
pub fn legacy_app_aliases(app_id: &str) -> &'static [&'static str] {
    match canonical_app_id(app_id) {
        "grok-build" => &["cursor"],
        "devin-desktop" => &["windsurf"],
        _ => &[],
    }
}

pub fn find_catalog_app(app_id: &str) -> Option<&'static CatalogApp> {
    let canonical = canonical_app_id(app_id);
    app_catalog().iter().find(|a| a.id == canonical)
}

#[derive(Debug, Clone, Default)]
pub struct ResolvedAppPaths {
    pub config_dir: PathBuf,
    pub primary_config: Option<PathBuf>,
    pub secondary_file: Option<PathBuf>,
    pub mcp_file: Option<PathBuf>,
    pub prompt_file: Option<PathBuf>,
    pub skills_dir: Option<PathBuf>,
    pub extra_skills_dirs: Vec<PathBuf>,
    pub managed_root: Option<PathBuf>,
    pub launch_path: Option<PathBuf>,
    pub cli_path: Option<PathBuf>,
}

fn env_path(var: &str) -> Option<PathBuf> {
    std::env::var(var)
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
}

fn expand_tilde_str(raw: &str, home_dir: &Path) -> PathBuf {
    let trimmed = raw.trim();
    if trimmed == "~" {
        return home_dir.to_path_buf();
    }
    if let Some(rest) = trimmed
        .strip_prefix("~/")
        .or_else(|| trimmed.strip_prefix("~\\"))
    {
        return home_dir.join(rest);
    }
    PathBuf::from(trimmed)
}

fn custom_dir_of(pref: Option<&AppPreferenceRecord>, home_dir: &Path) -> Option<PathBuf> {
    pref.map(|p| p.custom_config_dir.trim())
        .filter(|s| !s.is_empty())
        .map(|s| expand_tilde_str(s, home_dir))
}

fn claude_desktop_base_dir(home_dir: &Path) -> PathBuf {
    #[cfg(target_os = "macos")]
    {
        home_dir
            .join("Library")
            .join("Application Support")
            .join("Claude")
    }
    #[cfg(target_os = "windows")]
    {
        if let Some(appdata) = env_path("APPDATA") {
            appdata.join("Claude")
        } else {
            home_dir.join("AppData").join("Roaming").join("Claude")
        }
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        home_dir.join(".config").join("Claude")
    }
}

#[cfg(target_os = "macos")]
fn has_mac_app(names: &[&str]) -> bool {
    names
        .iter()
        .any(|name| Path::new("/Applications").join(name).exists())
}

#[cfg(target_os = "windows")]
fn has_win_local_app(subpaths: &[&str]) -> bool {
    env_path("LOCALAPPDATA").is_some_and(|base| subpaths.iter().any(|rel| base.join(rel).exists()))
}

pub fn detect_desktop_app_installed(app_id: &str, home_dir: &Path) -> bool {
    match canonical_app_id(app_id) {
        "claude-desktop" => {
            if claude_desktop_base_dir(home_dir).exists() {
                return true;
            }
            #[cfg(target_os = "macos")]
            {
                has_mac_app(&["Claude.app"])
            }
            #[cfg(target_os = "windows")]
            {
                has_win_local_app(&[
                    "AnthropicClaude",
                    r"Programs\claude-desktop",
                    r"Programs\Claude",
                ])
            }
            #[cfg(not(any(target_os = "macos", target_os = "windows")))]
            {
                false
            }
        }
        "chatgpt" => {
            // 仅检查 ChatGPT / Codex 桌面端本体目录，禁止仅因 ~/.codex/config.toml 存在就误判已安装
            #[cfg(target_os = "macos")]
            {
                has_mac_app(&["ChatGPT.app"])
            }
            #[cfg(target_os = "windows")]
            {
                has_win_local_app(&[r"Programs\ChatGPT", r"Programs\Codex++", r"OpenAI\ChatGPT"])
            }
            #[cfg(not(any(target_os = "macos", target_os = "windows")))]
            {
                false
            }
        }
        "antigravity" => {
            if home_dir.join(".gemini").join("antigravity").exists()
                || home_dir
                    .join(".gemini")
                    .join("config")
                    .join("mcp_config.json")
                    .is_file()
            {
                return true;
            }
            #[cfg(target_os = "macos")]
            {
                has_mac_app(&["Antigravity.app"])
            }
            #[cfg(target_os = "windows")]
            {
                has_win_local_app(&[r"Programs\Antigravity"])
            }
            #[cfg(not(any(target_os = "macos", target_os = "windows")))]
            {
                false
            }
        }
        "devin-desktop" => {
            if home_dir.join(".devin").exists()
                || home_dir.join(".codeium").join("windsurf").exists()
            {
                return true;
            }
            #[cfg(target_os = "macos")]
            {
                has_mac_app(&["Devin.app", "Devin Desktop.app", "Windsurf.app"])
            }
            #[cfg(target_os = "windows")]
            {
                has_win_local_app(&[
                    r"Programs\Devin",
                    r"Programs\Devin Desktop",
                    r"Programs\Windsurf",
                ])
            }
            #[cfg(not(any(target_os = "macos", target_os = "windows")))]
            {
                false
            }
        }
        "kimi-code" => {
            #[cfg(target_os = "macos")]
            {
                has_mac_app(&["Kimi Code.app"])
            }
            #[cfg(target_os = "windows")]
            {
                has_win_local_app(&[r"Programs\Kimi Code"])
            }
            #[cfg(not(any(target_os = "macos", target_os = "windows")))]
            {
                false
            }
        }
        "opencode" => {
            #[cfg(target_os = "macos")]
            {
                has_mac_app(&["OpenCode.app"])
            }
            #[cfg(target_os = "windows")]
            {
                has_win_local_app(&[r"Programs\@opencode-aidesktop", r"Programs\OpenCode"])
            }
            #[cfg(not(any(target_os = "macos", target_os = "windows")))]
            {
                false
            }
        }
        "grok-build" => {
            if home_dir.join(".grok").exists() || home_dir.join(".cursor").exists() {
                return true;
            }
            #[cfg(target_os = "macos")]
            {
                has_mac_app(&[
                    "Grok Desktop.app",
                    "Grok Build.app",
                    "Grok.app",
                    "Cursor.app",
                ])
            }
            #[cfg(target_os = "windows")]
            {
                has_win_local_app(&[
                    r"Programs\Grok Desktop",
                    r"Programs\Grok Build",
                    r"Programs\cursor",
                ])
            }
            #[cfg(not(any(target_os = "macos", target_os = "windows")))]
            {
                false
            }
        }
        "kiro" => {
            #[cfg(target_os = "macos")]
            {
                has_mac_app(&["Kiro.app"])
            }
            #[cfg(target_os = "windows")]
            {
                has_win_local_app(&[r"Programs\Kiro"])
            }
            #[cfg(not(any(target_os = "macos", target_os = "windows")))]
            {
                false
            }
        }
        "codebuddy" => {
            #[cfg(target_os = "macos")]
            {
                has_mac_app(&["CodeBuddy.app", "WorkBuddy.app"])
            }
            #[cfg(target_os = "windows")]
            {
                has_win_local_app(&[r"Programs\CodeBuddy", r"Programs\WorkBuddy"])
            }
            #[cfg(not(any(target_os = "macos", target_os = "windows")))]
            {
                false
            }
        }
        "xintian-claw" => {
            if home_dir.join(".xintian-claw").exists() {
                return true;
            }
            #[cfg(target_os = "macos")]
            {
                has_mac_app(&["心甜Claw.app", "XinTianClaw.app"])
                    || home_dir.join("Applications").join("心甜Claw.app").exists()
                    || home_dir
                        .join("Applications")
                        .join("XinTianClaw.app")
                        .exists()
            }
            #[cfg(target_os = "windows")]
            {
                has_win_local_app(&[
                    r"心甜Claw\xintian-claw.exe",
                    r"心甜Claw\xtcli.exe",
                    r"Programs\心甜Claw\xintian-claw.exe",
                    r"Programs\XinTianClaw\xintian-claw.exe",
                ])
            }
            #[cfg(not(any(target_os = "macos", target_os = "windows")))]
            {
                false
            }
        }
        _ => false,
    }
}

pub fn resolve_app_paths(
    app_id: &str,
    home_dir: &Path,
    openclaw_dir: &Path,
    pref: Option<&AppPreferenceRecord>,
) -> Result<ResolvedAppPaths, String> {
    let canonical_id = canonical_app_id(app_id);
    let custom = custom_dir_of(pref, home_dir);
    let has_custom = custom.is_some();
    let edition = pref.map(|p| p.edition.trim()).unwrap_or("");

    let resolved = match canonical_id {
        "claude-code" => {
            let env_claude_dir = std::env::var("CLAUDE_CONFIG_DIR")
                .ok()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .map(|s| expand_tilde_str(&s, home_dir));
            let dir_override = custom.or(env_claude_dir);
            let has_override = dir_override.is_some();
            let dir = dir_override.unwrap_or_else(|| home_dir.join(".claude"));
            let mcp = if has_override {
                dir.join(".claude.json")
            } else {
                home_dir.join(".claude.json")
            };
            ResolvedAppPaths {
                primary_config: Some(dir.join("settings.json")),
                mcp_file: Some(mcp),
                prompt_file: Some(dir.join("CLAUDE.md")),
                skills_dir: Some(dir.join("skills")),
                config_dir: dir,
                ..Default::default()
            }
        }
        "codex" | "chatgpt" => {
            let dir = custom
                .or_else(|| env_path("CODEX_HOME"))
                .unwrap_or_else(|| home_dir.join(".codex"));
            let toml = dir.join("config.toml");
            ResolvedAppPaths {
                primary_config: Some(toml.clone()),
                secondary_file: Some(dir.join("auth.json")),
                mcp_file: Some(toml),
                prompt_file: Some(dir.join("AGENTS.md")),
                skills_dir: Some(dir.join("skills")),
                config_dir: dir,
                ..Default::default()
            }
        }
        "gemini-cli" => {
            let dir = custom.unwrap_or_else(|| home_dir.join(".gemini"));
            let settings = dir.join("settings.json");
            ResolvedAppPaths {
                primary_config: Some(dir.join(".env")),
                secondary_file: Some(settings.clone()),
                mcp_file: Some(settings),
                prompt_file: Some(dir.join("GEMINI.md")),
                skills_dir: Some(dir.join("skills")),
                config_dir: dir,
                ..Default::default()
            }
        }
        "antigravity" => {
            let dir = custom.unwrap_or_else(|| home_dir.join(".gemini"));
            let mcp = dir.join("config").join("mcp_config.json");
            let shared_skills = home_dir.join(".agents").join("skills");
            let extra_skills = dir.join("config").join("skills");
            ResolvedAppPaths {
                primary_config: Some(mcp.clone()),
                mcp_file: Some(mcp),
                prompt_file: Some(dir.join("GEMINI.md")),
                skills_dir: Some(shared_skills),
                extra_skills_dirs: vec![extra_skills],
                config_dir: dir,
                ..Default::default()
            }
        }
        "claude-desktop" => {
            let dir = custom.unwrap_or_else(|| claude_desktop_base_dir(home_dir));
            let cfg = dir.join("claude_desktop_config.json");
            ResolvedAppPaths {
                primary_config: Some(cfg.clone()),
                mcp_file: Some(cfg),
                config_dir: dir,
                ..Default::default()
            }
        }
        "qwen-code" => {
            let dir = custom
                .or_else(|| env_path("QWEN_CODE_HOME"))
                .unwrap_or_else(|| home_dir.join(".qwen"));
            let settings = dir.join("settings.json");
            ResolvedAppPaths {
                primary_config: Some(dir.join(".env")),
                secondary_file: Some(settings.clone()),
                mcp_file: Some(settings),
                prompt_file: Some(dir.join("QWEN.md")),
                skills_dir: Some(dir.join("skills")),
                config_dir: dir,
                ..Default::default()
            }
        }
        "kimi-code" => {
            let dir = custom
                .or_else(|| env_path("KIMI_CODE_HOME"))
                .unwrap_or_else(|| home_dir.join(".kimi-code"));
            ResolvedAppPaths {
                primary_config: Some(dir.join("config.toml")),
                mcp_file: Some(dir.join("mcp.json")),
                prompt_file: Some(dir.join("AGENTS.md")),
                skills_dir: Some(dir.join("skills")),
                config_dir: dir,
                ..Default::default()
            }
        }
        "minimax-code" => {
            let dir = custom
                .or_else(|| env_path("MINIMAX_DATA_DIR"))
                .or_else(|| env_path("MAVIS_DATA_DIR"))
                .unwrap_or_else(|| home_dir.join(".minimax"));
            ResolvedAppPaths {
                primary_config: Some(dir.join("config.yaml")),
                mcp_file: Some(dir.join("mcp.json")),
                prompt_file: Some(dir.join("AGENTS.md")),
                skills_dir: Some(dir.join("skills")),
                config_dir: dir,
                ..Default::default()
            }
        }
        "copilot-cli" => {
            let dir = custom
                .or_else(|| env_path("COPILOT_HOME"))
                .unwrap_or_else(|| home_dir.join(".copilot"));
            let mcp = dir.join("mcp-config.json");
            ResolvedAppPaths {
                primary_config: Some(mcp.clone()),
                mcp_file: Some(mcp),
                prompt_file: Some(dir.join("copilot-instructions.md")),
                skills_dir: Some(dir.join("skills")),
                config_dir: dir,
                ..Default::default()
            }
        }
        "qoder-cli" => {
            let dir = if let Some(c) = custom {
                c
            } else if edition == "cn"
                || (edition.is_empty()
                    && !home_dir.join(".qoder").exists()
                    && home_dir.join(".qoder-cn").exists())
            {
                home_dir.join(".qoder-cn")
            } else {
                home_dir.join(".qoder")
            };
            let settings = dir.join("settings.json");
            ResolvedAppPaths {
                primary_config: Some(settings.clone()),
                mcp_file: Some(settings),
                prompt_file: Some(dir.join("AGENTS.md")),
                skills_dir: Some(dir.join("skills")),
                config_dir: dir,
                ..Default::default()
            }
        }
        "openclaw" => {
            let dir = custom.unwrap_or_else(|| openclaw_dir.to_path_buf());
            ResolvedAppPaths {
                primary_config: Some(dir.join("openclaw.json")),
                mcp_file: Some(dir.join("mcp.json")),
                prompt_file: Some(dir.join("workspace").join("AGENTS.md")),
                skills_dir: Some(dir.join("skills")),
                config_dir: dir,
                ..Default::default()
            }
        }
        "hermes" => {
            let dir = custom
                .or_else(|| {
                    crate::commands::portable::portable_context().map(|ctx| ctx.hermes_home.clone())
                })
                .or_else(|| env_path("HERMES_HOME"))
                .unwrap_or_else(|| home_dir.join(".hermes"));
            let yaml = dir.join("config.yaml");
            ResolvedAppPaths {
                primary_config: Some(yaml.clone()),
                secondary_file: Some(dir.join(".env")),
                mcp_file: Some(yaml),
                prompt_file: Some(dir.join("SOUL.md")),
                skills_dir: Some(dir.join("skills")),
                config_dir: dir,
                ..Default::default()
            }
        }
        "opencode" => {
            let managed_root = openclaw_dir.join("clawpanel").join("opencode");
            let managed_cfg = managed_root
                .join("home")
                .join("config")
                .join("opencode.json");
            let global_dir = custom.unwrap_or_else(|| home_dir.join(".config").join("opencode"));
            let global_cfg = global_dir.join("opencode.json");
            let use_managed =
                !has_custom && (managed_cfg.is_file() || managed_root.join("runtime").exists());
            let cfg = if use_managed { managed_cfg } else { global_cfg };
            let dir = cfg.parent().unwrap_or(&global_dir).to_path_buf();
            ResolvedAppPaths {
                primary_config: Some(cfg.clone()),
                mcp_file: Some(cfg),
                prompt_file: Some(dir.join("AGENTS.md")),
                skills_dir: Some(dir.join("skills")),
                managed_root: Some(managed_root),
                config_dir: dir,
                ..Default::default()
            }
        }
        "deepseek-harness" => {
            let managed_root = openclaw_dir.join("clawpanel").join("deepseek-harness");
            let dir = custom.unwrap_or_else(|| managed_root.clone());
            ResolvedAppPaths {
                primary_config: Some(dir.join("switch-provider.json")),
                managed_root: Some(managed_root),
                config_dir: dir,
                ..Default::default()
            }
        }
        "pi" => {
            let managed_root = openclaw_dir.join("clawpanel").join("pi");
            let dir = custom.unwrap_or_else(|| managed_root.join("home").join("agent"));
            ResolvedAppPaths {
                primary_config: Some(dir.join("models.json")),
                skills_dir: Some(dir.join("skills")),
                managed_root: Some(managed_root),
                config_dir: dir,
                ..Default::default()
            }
        }
        "devin-desktop" => {
            let devin_dir = home_dir.join(".devin");
            let legacy_windsurf_dir = home_dir.join(".codeium").join("windsurf");
            let has_devin_active =
                devin_dir.join("mcp.json").exists() || devin_dir.join("skills").exists();
            let has_legacy_windsurf = legacy_windsurf_dir.join("mcp_config.json").exists()
                || legacy_windsurf_dir.exists();
            let use_legacy_windsurf = !has_custom && !has_devin_active && has_legacy_windsurf;
            let dir = custom.unwrap_or(if use_legacy_windsurf {
                legacy_windsurf_dir
            } else {
                devin_dir
            });
            let is_windsurf_dir = use_legacy_windsurf
                || dir
                    .file_name()
                    .and_then(|s| s.to_str())
                    .is_some_and(|n| n.eq_ignore_ascii_case("windsurf"));
            let mcp = if is_windsurf_dir {
                dir.join("mcp_config.json")
            } else {
                dir.join("mcp.json")
            };
            ResolvedAppPaths {
                primary_config: Some(mcp.clone()),
                mcp_file: Some(mcp),
                skills_dir: Some(dir.join("skills")),
                config_dir: dir,
                ..Default::default()
            }
        }
        "cline" => {
            let dir = custom.unwrap_or_else(|| home_dir.join(".cline"));
            let mcp = dir
                .join("data")
                .join("settings")
                .join("cline_mcp_settings.json");
            ResolvedAppPaths {
                primary_config: Some(mcp.clone()),
                mcp_file: Some(mcp),
                skills_dir: Some(dir.join("skills")),
                config_dir: dir,
                ..Default::default()
            }
        }
        "roo-code" => {
            let dir = custom.unwrap_or_else(|| {
                #[cfg(target_os = "macos")]
                {
                    home_dir
                        .join("Library")
                        .join("Application Support")
                        .join("Code")
                        .join("User")
                        .join("globalStorage")
                        .join("rooveterinaryinc.roo-cline")
                        .join("settings")
                }
                #[cfg(target_os = "windows")]
                {
                    env_path("APPDATA")
                        .unwrap_or_else(|| home_dir.join("AppData").join("Roaming"))
                        .join("Code")
                        .join("User")
                        .join("globalStorage")
                        .join("rooveterinaryinc.roo-cline")
                        .join("settings")
                }
                #[cfg(not(any(target_os = "macos", target_os = "windows")))]
                {
                    home_dir
                        .join(".config")
                        .join("Code")
                        .join("User")
                        .join("globalStorage")
                        .join("rooveterinaryinc.roo-cline")
                        .join("settings")
                }
            });
            let mcp = dir.join("mcp_settings.json");
            ResolvedAppPaths {
                primary_config: Some(mcp.clone()),
                mcp_file: Some(mcp),
                config_dir: dir,
                ..Default::default()
            }
        }
        "kiro" => {
            let dir = custom.unwrap_or_else(|| home_dir.join(".kiro"));
            let mcp = dir.join("settings").join("mcp.json");
            ResolvedAppPaths {
                primary_config: Some(mcp.clone()),
                mcp_file: Some(mcp),
                prompt_file: Some(dir.join("steering").join("clawpanel-global.md")),
                skills_dir: Some(dir.join("skills")),
                config_dir: dir,
                ..Default::default()
            }
        }
        "codebuddy" => {
            let dir = custom.unwrap_or_else(|| home_dir.join(".workbuddy"));
            let mcp = dir.join("mcp.json");
            ResolvedAppPaths {
                primary_config: Some(mcp.clone()),
                mcp_file: Some(mcp),
                prompt_file: Some(dir.join("AGENTS.md")),
                skills_dir: Some(dir.join("skills")),
                config_dir: dir,
                ..Default::default()
            }
        }
        "factory-droid" => {
            let dir = custom.unwrap_or_else(|| home_dir.join(".factory"));
            let mcp = dir.join("mcp.json");
            ResolvedAppPaths {
                primary_config: Some(mcp.clone()),
                mcp_file: Some(mcp),
                skills_dir: Some(dir.join("skills")),
                config_dir: dir,
                ..Default::default()
            }
        }
        "aider" => {
            let dir = custom.unwrap_or_else(|| home_dir.to_path_buf());
            let cfg = dir.join(".aider.conf.yml");
            ResolvedAppPaths {
                primary_config: Some(cfg),
                config_dir: dir,
                ..Default::default()
            }
        }
        "grok-build" => {
            let grok_dir = home_dir.join(".grok");
            let cursor_dir = home_dir.join(".cursor");
            let has_grok_active = grok_dir.join("mcp.json").exists()
                || grok_dir.join("GROK.md").exists()
                || grok_dir.join("skills").exists();
            let has_legacy_cursor = cursor_dir.join("mcp.json").exists() || cursor_dir.exists();
            let use_legacy_cursor = !has_custom && !has_grok_active && has_legacy_cursor;
            let dir = custom.unwrap_or(if use_legacy_cursor {
                cursor_dir
            } else {
                grok_dir
            });
            let is_cursor_dir = use_legacy_cursor
                || dir
                    .file_name()
                    .and_then(|s| s.to_str())
                    .is_some_and(|n| n.eq_ignore_ascii_case(".cursor"));
            let mcp = dir.join("mcp.json");
            let prompt = if is_cursor_dir {
                dir.join("rules").join("clawpanel-global.mdc")
            } else {
                dir.join("GROK.md")
            };
            ResolvedAppPaths {
                primary_config: Some(mcp.clone()),
                mcp_file: Some(mcp),
                prompt_file: Some(prompt),
                skills_dir: Some(dir.join("skills")),
                config_dir: dir,
                ..Default::default()
            }
        }
        "oh-my-pi" => {
            let dir = custom.unwrap_or_else(|| home_dir.join(".omp"));
            let models = dir.join("models.json");
            ResolvedAppPaths {
                primary_config: Some(models),
                mcp_file: Some(dir.join("mcp.json")),
                prompt_file: Some(dir.join("AGENTS.md")),
                skills_dir: Some(dir.join("skills")),
                config_dir: dir,
                ..Default::default()
            }
        }
        "zcode" => {
            let dir = custom.unwrap_or_else(|| home_dir.join(".zcode"));
            let settings = dir.join("settings.json");
            ResolvedAppPaths {
                primary_config: Some(settings),
                mcp_file: Some(dir.join("mcp.json")),
                prompt_file: Some(dir.join("AGENTS.md")),
                skills_dir: Some(dir.join("skills")),
                config_dir: dir,
                ..Default::default()
            }
        }
        "step-code" => {
            let dir = custom.unwrap_or_else(|| home_dir.join(".step-code"));
            let settings = dir.join("settings.json");
            ResolvedAppPaths {
                primary_config: Some(settings),
                mcp_file: Some(dir.join("mcp.json")),
                prompt_file: Some(dir.join("AGENTS.md")),
                skills_dir: Some(dir.join("skills")),
                config_dir: dir,
                ..Default::default()
            }
        }
        "xintian-claw" => {
            let dir = custom.unwrap_or_else(|| home_dir.join(".xintian-claw"));
            let (launch_path, cli_path) = {
                #[cfg(target_os = "windows")]
                {
                    let local_app = env_path("LOCALAPPDATA")
                        .unwrap_or_else(|| home_dir.join("AppData").join("Local"));
                    let primary_launch = local_app.join("心甜Claw").join("xintian-claw.exe");
                    let launch = if primary_launch.exists() {
                        primary_launch
                    } else {
                        [
                            local_app
                                .join("Programs")
                                .join("心甜Claw")
                                .join("xintian-claw.exe"),
                            local_app
                                .join("Programs")
                                .join("XinTianClaw")
                                .join("xintian-claw.exe"),
                        ]
                        .into_iter()
                        .find(|p| p.exists())
                        .unwrap_or(primary_launch)
                    };
                    let cli = local_app.join("心甜Claw").join("xtcli.exe");
                    (Some(launch), Some(cli))
                }
                #[cfg(target_os = "macos")]
                {
                    let candidates = [
                        PathBuf::from("/Applications/心甜Claw.app"),
                        PathBuf::from("/Applications/XinTianClaw.app"),
                        home_dir.join("Applications").join("心甜Claw.app"),
                        home_dir.join("Applications").join("XinTianClaw.app"),
                    ];
                    let launch = candidates
                        .into_iter()
                        .find(|p| p.exists())
                        .unwrap_or_else(|| PathBuf::from("/Applications/心甜Claw.app"));
                    let cli_in_app = launch.join("Contents").join("MacOS").join("xtcli");
                    let cli = if cli_in_app.exists() {
                        cli_in_app
                    } else {
                        let local_cli = home_dir.join(".local").join("bin").join("xtcli");
                        if local_cli.exists() {
                            local_cli
                        } else {
                            cli_in_app
                        }
                    };
                    (Some(launch), Some(cli))
                }
                #[cfg(not(any(target_os = "macos", target_os = "windows")))]
                {
                    let local_launch = home_dir.join(".local").join("bin").join("xintian-claw");
                    let launch = if local_launch.exists() {
                        local_launch
                    } else {
                        let sys_launch = PathBuf::from("/usr/bin/xintian-claw");
                        if sys_launch.exists() {
                            sys_launch
                        } else {
                            local_launch
                        }
                    };
                    let cli = home_dir.join(".local").join("bin").join("xtcli");
                    (Some(launch), Some(cli))
                }
            };
            ResolvedAppPaths {
                primary_config: Some(dir.join(".claw-edition.json")),
                launch_path,
                cli_path,
                config_dir: dir,
                ..Default::default()
            }
        }
        other => return Err(format!("未知工具: {other}")),
    };
    Ok(resolved)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn modernizes_2027_catalog_aliases_and_legacy_path_fallbacks() {
        assert_eq!(app_catalog().len(), 28);
        assert!(app_catalog()
            .iter()
            .all(|a| a.id != "cursor" && a.id != "windsurf"));

        let grok = find_catalog_app("grok-build").unwrap();
        assert_eq!(grok.kind, "ide");
        assert_eq!(grok.tier, 1);
        assert!(grok.capabilities.skills);
        assert_eq!(find_catalog_app("cursor").unwrap().id, "grok-build");

        let devin = find_catalog_app("devin-desktop").unwrap();
        assert_eq!(devin.kind, "ide");
        assert_eq!(devin.tier, 2);
        assert_eq!(devin.binary, "devin");
        assert_eq!(find_catalog_app("windsurf").unwrap().id, "devin-desktop");

        let home = std::env::temp_dir().join(format!(
            "clawpanel-cat2027-{}",
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(1)
        ));
        let openclaw = home.join(".openclaw");
        std::fs::create_dir_all(&openclaw).unwrap();

        // 干净目录默认使用 ~/.grok 与 ~/.devin
        let g0 = resolve_app_paths("grok-build", &home, &openclaw, None).unwrap();
        assert_eq!(g0.config_dir, home.join(".grok"));
        assert_eq!(g0.prompt_file, Some(home.join(".grok").join("GROK.md")));
        assert_eq!(g0.skills_dir, Some(home.join(".grok").join("skills")));

        let d0 = resolve_app_paths("devin-desktop", &home, &openclaw, None).unwrap();
        assert_eq!(d0.config_dir, home.join(".devin"));
        assert_eq!(d0.mcp_file, Some(home.join(".devin").join("mcp.json")));

        // 存在旧目录时自动平滑回退
        let cursor_dir = home.join(".cursor");
        std::fs::create_dir_all(&cursor_dir).unwrap();
        std::fs::write(cursor_dir.join("mcp.json"), "{}\n").unwrap();
        let g1 = resolve_app_paths("cursor", &home, &openclaw, None).unwrap();
        assert_eq!(g1.config_dir, cursor_dir);
        assert_eq!(
            g1.prompt_file,
            Some(cursor_dir.join("rules").join("clawpanel-global.mdc"))
        );
        assert!(detect_desktop_app_installed("grok-build", &home));

        let ws_dir = home.join(".codeium").join("windsurf");
        std::fs::create_dir_all(&ws_dir).unwrap();
        std::fs::write(ws_dir.join("mcp_config.json"), "{}\n").unwrap();
        let d1 = resolve_app_paths("windsurf", &home, &openclaw, None).unwrap();
        assert_eq!(d1.config_dir, ws_dir);
        assert_eq!(d1.mcp_file, Some(ws_dir.join("mcp_config.json")));
        assert!(detect_desktop_app_installed("devin-desktop", &home));

        let _ = std::fs::remove_dir_all(&home);
    }
}
