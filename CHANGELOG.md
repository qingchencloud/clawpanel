# 更新日志

本项目的所有重要变更都将记录在此文件中。

格式遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，
版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## [1.1.0] - 2027-01-02

### 新增 (Added)

- **Switch-First 2.0 统一工具台（32 工具 · 双端 102/102 命令对等）**：新增 `Trae`、`Zed`、`Grok CLI`、`WorkBuddy AI` 适配与本地官方 SVG 图标，Rust 桌面端与 Node Web Headless 端共享统一 SQLite WAL Schema 与全量命令契约。
- **离线全工具用量汇总与结构化会话阅读器**：新增跨工具离线 Token/费用汇总、365 天 SVG 活动热力图、`byProject` 项目排行，以及带工具调用与长文折叠的结构化轮次阅读器。
- **多开隔离工作区与 Windows WSL2 双向安全同步**：支持 15 款 CLI/IDE 声明式多开隔离工作区与置顶，新增 Windows 与 WSL2 发行版之间的配置/技能双向差异预览与原子安全同步。
- **AES-256-GCM 凭证保险箱与 7 平台官方账号驾驶舱**：跨端字节一致 AES-256-GCM 加密存储与 30 天加密回收站；官方账号驾驶舱扩展至 7 平台（新增 Qoder / ZCode），支持标签与套餐管理、手动只读额度检测（含 60s 冷却保护）、双账号对比，以及系统托盘缓存摘要与置顶多开实例子菜单。
- **零依赖 CLI、Stdio MCP Server 与一键注册**：新增 `clawpanel` 命令行入口（`scripts/clawpanel-cli.mjs`）与双帧 Stdio MCP Server（9 工具，含 `cli_allow_writes` 默认拒绝写保护），并在设置页实验室提供各 AI 工具一键注册面板。
- **桌面端一键更新与官网签到桥接**：支持桌面端内置安装包下载/覆盖更新与重构后的更新日志弹窗；新增官网账户每日签到积分领取桥接、UI 引导与 11 国语言翻译支持。

### 修复与加固 (Fixed & Security)

- **官方通道与 OpenClaw 元数据对齐**：净化官方通道请求体多余字段并同步 OpenClaw 兼容元数据。
- **跨平台路径与 CI/单测稳定性加固**：兼容 `/` 与 `\` 的跨平台 `cwd` 解析，为 Linux/macOS 补充 WSL 辅助代码条件编译门禁，并将本地路由异步单测改为有界轮询消除竞态波动。

## [1.0.2] - 2027-01-02

### 安全加固 (Security)

- **WebView 与 Web 服务端纵深防御**：全面清除 Markdown/设置页/Skills/渠道页渲染中的 XSS 与单引号注入风险，为外部链接与远端图片补齐 `http/https` 协议及凭据校验，收敛 `activity.js` 远端图片加载；移除任意 `Origin` 反射与 `Allow-Credentials: true` 跨域策略，强制 `POST` + `application/json` + `SameSite=Strict` 会话 Cookie，阻止 `auth_check` 泄漏默认密码并在修改默认密码前执行后端 `403 PASSWORD_CHANGE_REQUIRED` 门禁。
- **SSRF、DNS Rebinding 与脱敏导出防护**：本地代理增加回环 `Host` 与 `Sec-Fetch-Site` 校验；远端探测/WebDAV/OAuth 引入 DNS 固定、IPv6/NAT64 私网拦截与最多 5 跳校验重定向；导出与备份快照自动脱敏 `mcpServers.env/headers`、`providerConfig` 与代理凭据并以 `0600` 权限落盘；使用高熵加密密钥持久化官网 Vault，消除路径穿越、Zip Slip 与 Windows 终端命令注入风险。

### 修复 (Fixed)

- **配置编解码零数据丢失与资产准确性**：重构 Node/Rust 无损 TOML 补丁（支持引号分段键、多行边界、CRLF 与内联表升级）及 JSONC 保注释补丁；清除 13 款模型工具适配器的跨通道旧模型残留，修复 Claude Code 顶层 `model` 与 Hermes YAML 补丁；中文与含点号 MCP 改为确定性 `mcp-<sha256>` 键并保留扩展字段；补充 Prompts `presetId: ''` 停用与快照恢复、Windows 目录 Junction 安全移除、以及基于事务与符号链接目标保护的原子写回。
- **本地路由内核与 SSE 协议保真**：拆分断路器只读观测与 `try_acquire_attempt` 探测租约以消除 `HalfOpen` 死锁与全熔断雪崩；认证 Fail-Closed 内存缓存与 Tokio 非阻塞异步日志落盘；补全多模态 `Image` IR、OpenAI Responses 推理生命周期、Anthropic `thinking` 剥离与完整工具参数组装、WHATWG 多行 SSE `data:` 解析、Gemini `x-goog-api-key` 认证与 `thoughtsTokenCount` 计费修正，并支持客户端断开实时取消上游请求。
- **会话读取与跨平台稳定性**：重构 `sessions` 为 64KB 流式分块读取并收紧删除白名单、命令参数转义与 Codex/OpenCode/Kimi 解析；修复官网直连在 Node 25 `undici` 下 `401` 握手导致的 `ArrayBuffer` detached 异常（改为 UTF-8 文本体传输）、macOS 凭证 `clippy::needless-return` 编译问题，以及托盘 `tier_models` 保留与轻量退出标记。

### 优化 (Changed)

- **第一性原理交互与多引擎体验升级**：实现路由状态与 URL 驱动多引擎状态机（保留 `#/apps` 默认首页）、`Escape` 多层模态栈与组件 `cleanup()` 生命周期管理、单调 `_cacheGen` 缓存失效保护；完善代理停止确认与恢复提示、快捷切换即时生效、Smart Paste 自动识别、抽屉底部统一提交（含 WSL 路径兼容）、Prompts 覆盖确认与 WebDAV 预设预存、远端节点提示及 CSV 公式注入转义。
- **主题、布局与 11 语种完整度**：修复 `top_bar` 窄屏负向滚动裁剪与横向导航按钮、`compact_dock` 短屏 `#btn-back-to-hub` 溢出、`z-index` 层级冲突、`.clawtheme.json` 字体与配色归一化及深色模式对比度；补齐全部 11 种界面语言缺失键、占位符与渠道指引翻译。

### 测试 (Tests)

- **红队回归与多平台算力集群验收**：新增并强化零数据丢失、红队安全、流式会话、路由内核、前端安全与交互、主题布局及 11 语种占位符测试集；在 Windows（x64）、Linux（Ubuntu 24.04 x64）与 macOS（Apple Silicon，Node v25.6.0）完成 Rust `clippy`/`test`、Node 全量单测与隔离生产 Web UI 实测验证。

## [1.0.1] - 2027-01-02

### 新增 (Added)

- **官网账户页升级为 Switch-First 批量接入中心（`#/account`）**：
  - 首屏新增「一键批量接入官方通道」工作台卡片，展示本机已安装且支持模型配置的全部 AI 工具（Claude Code、Codex CLI、Gemini CLI、OpenClaw 等），支持批量勾选、统一选择官方模型、一键并发同步至本地智能路由，并实时呈现每款工具的接入状态与独立错误透出；兼容 11 种界面语言。
  - 原受管引擎配置卡片收纳至底部折叠区块，聚焦高频多工具批量配置体验。
- **安装来源识别与透明展示**：
  - 桌面端（Rust）与 Web 端（Node）同步新增跨平台 `detectInstallSource` 识别（`npm` / `pnpm` / `bun` / `uv` / `pipx` / `pip` / `Homebrew` / `WinGet` / `Microsoft Store` / 独立安装器 / 受管运行时），在工具卡片与详情维护抽屉清晰展示当前安装来源标签。

### 修复 (Fixed)

- **彻底修复工具卸载残留与多源副本误报**：
  - 支持 **OpenClaw 汉化版（`@qingchencloud/openclaw-zh`）** 自动识别、保版本升级/重装、检查更新命中汉化包，以及卸载时双包（`openclaw` + `@qingchencloud/openclaw-zh`）与 `pnpm`/`bun` 全覆盖清理。
  - 增强 Windows npm 卸载后的安全兜底：当目标包目录已清除且位于 npm 前缀目录内时自动清理孤立的 `.cmd`/`.ps1` shim，杜绝“已卸载但命令仍在 PATH 中”的残留。
  - 修复 `aider` 等 Python 工具卸载遗漏问题：自动依次尝试 `uv`、`pipx` 与 `python -m pip` 多管理器清理。
  - 卸载完成后诚实校验 `fullyRemoved` 与 `remainingBinaryPath`：若本机仍存在 WinGet/Homebrew/独立安装器等外部副本，明确提示残留路径与来源指引，不再误报已完全卸载。
  - 修复仅残留配置文件（无可执行二进制）导致 `openclaw`、`kimi-code` 误报已安装的问题，并加固 `isOpenClawZhInstalled` 防止 preinstall 失败后的空目录误判。
- **版本显示与三端实测加固**：
  - 修复 OpenClaw 等带前缀版本字符串在抽屉标题栏出现双 `v`（如 `vOpenClaw 2026.7.1-zh.2`）的徽标格式化问题。
  - 针对低配 Linux 上 `gemini-cli --version` 冷启动超时导致版本号为空的问题，将版本探测超时提升至 `5000ms` 并新增毫秒级 `package.json` 版本兜底读取（Rust + Node 双端对等）。
  - 优化安装失败错误信息：自动剥离 npm 尾部冗余日志路径噪音，并为 Node.js 版本门槛报错（如 OpenClaw 要求 `Node >=24.16.0`）追加清晰的中文升级指引。
  - 移除 `src-tauri/Cargo.toml` 冗余 `homepage` 字段，消除 Rust 1.100+ `cargo::redundant_homepage` 编译告警。

### 文档与生态 (Docs)

- 全部 11 语种 `README*.md` 替换为 `v1.0` 全新实拍脱敏高清截图（含浅/深色工具台、本地智能路由、全局 Prompts 工作台、流量看板、会话浏览器与 8 套主题模板）。
- 完成 Windows x64 / macOS arm64 / Linux x64 三平台隔离真实客户端生命周期 E2E 回归验证。

## [1.0.0] - 2027-01-02

> **重大里程碑版本**：ClawPanel 正式进化为 **Switch-First 的 AI CLI 与 Agent 统一控制中心、本地智能路由与全生命周期运维台**，桌面端（Rust / Tauri v2）与 Web 服务端（Node.js Headless）实现 84/84 命令全双端零漂移。

### 新增 (Added)

- **AI 工具台（`#/apps`）与 2027 现代工具目录（28 款）**：
  - 统一纳管 Claude Code、Codex CLI、ChatGPT Desktop、Antigravity、Gemini CLI、Grok Build（原 Cursor，兼容旧 `~/.cursor`）、Devin Desktop（原 Windsurf，兼容旧 `~/.codeium/windsurf`）、Kimi Code、Qwen Code、MiniMax Code、GitHub Copilot CLI、Qoder CLI、Aider、AWS Kiro、Cline、Roo Code、CodeBuddy、Factory Droid、Oh My Pi、ZCode、Step Code，以及心甜Claw（实时状态与一键启动）和 5 大受管引擎（OpenClaw、Hermes Agent、OpenCode、DeepSeek Harness、Pi）；全部配备本地官方品牌矢量/高清图标（零外链）。
  - 支持 **已安装 / 未安装 / 全部 × CLI / IDE / Agent** 双维联动筛选、中文输入法安全搜索、卡片直接 **`☆ / ★` 一键置顶**、新装工具 **10 分钟短暂浮顶（「刚刚安装」）**、**最近安装 / 智能排序 / 自定义拖拽与 `↑/↓` 排序 / 按名称排序**。
  - 点击任意卡片滑出统一 4 级右侧详情与配置抽屉（模型切换、自定义/WSL 目录、4 步兼容性体检、详情与维护）。
- **工具全生命周期管理与全站实时进度系统**：
  - 双端落地完整的 **安装 / 升级 / 重装 / 卸载 / 版本检查**（支持 npm、PyPI / `uv` 与官网下载页检测），单队列防并发损坏，重装与卸载严格保留用户本地配置与密钥目录。
  - 新增全站顶部细进度条、右下角悬浮任务进度中心与卡片/抽屉内嵌进度条，实时按行流式展示 `npm`/`uv`/`pip` 控制台日志与阶段百分比。
- **本地智能路由与模型线路中心（`#/router`）**：
  - 零第三方推广杂音：仅内置 ClawPanel 官方通道（`claw.qt.cool`，桌面端与 Web 端均支持完整 OAuth/DPoP 一键登录绑定），第三方线路完全开放，支持智能粘贴识别 `.env` / `curl`、自动协议探测、多端点测速与 1-Token 真实流式健康检查。
  - 支持四协议（Anthropic Messages / OpenAI Completions / OpenAI Responses / Google Gemini）12 组全流式 SSE 互转、请求纠偏（Rectifier）、3 态熔断自动故障转移（Failover）与官方通道自动兜底。
- **共享资产与原子配置快照（`#/assets`）**：
  - **MCP 服务器跨工具矩阵**：统一管理 stdio/http/sse MCP，自动识别共享物理文件并防重复写入，默认聚焦已安装工具。
  - **全局 Prompts 选工具工作台**：顶部工具栏一键切换工具、直读本机规则文件路径与共用提示、卡片一键启用（自动 SHA-256 备份）、780px 宽屏 `编写 / 实时预览` 弹窗。
  - **Skills 中心仓**：支持从本机发现纳管、GitHub 仓库浏览安装、ZIP 导入（含 Zip-Bomb 与软链防护）及跨工具 symlink/copy 分发。
  - **配置快照回滚**：每次写入前自动留存 SHA-256 快照并永久保护基线快照，支持字节级一键回滚。
- **流量消费看板与全屏会话浏览器（`#/activity`）**：
  - 对标专业可观测看板：支持今日 / 近 7 天 / 近 30 天 / 全部时间窗、5 维 KPI（含缓存命中率）、USD/CNY 即时换算、交互式双模 SVG 趋势图、按工具 / 模型 / 线路三联排行、内建模型单价表编辑与一键 AI 排障。
  - 全视口双栏会话浏览器：统一检索 Claude Code、Codex / ChatGPT、Gemini CLI、OpenCode、OpenClaw、Hermes、Pi、Qwen、Kimi 历史会话，支持 Markdown 富文本渲染、单条复制、导出 `.md`、在终端一键恢复与安全清理。
- **8 套官方高级主题模板与 4 种导航布局系统（设置 → 外观显示）**：
  - 完整引入源自心甜Claw 设计语言的 8 套主题：**温润纸墨（默认浅色）**、**极简精密（默认深色）**、**极净原生（悬浮浮岛）**、**深夜指挥舱**、**森屿松影**、**瑞士海报（顶部通栏导航）**、**星海工坊**、**暖咖手账（极简 Dock）**；支持 `.clawtheme.json` 主题包安全导入导出与跨端互通。
  - 新增桌面端轻量模式、系统托盘实盘线路热切与多机节点 / 加密备份 / WebDAV 云同步。

### 变更 (Changed)

- **关于页与启动屏彻底解绑 OpenClaw**：升级为纯粹的 ClawPanel 多工具控制台品牌展示页与心甜Claw 生态联动卡片；清理历史左上角折叠/引擎切换残留与 12 份废弃脚本文件。
- **设置页双栏重构**：改为左侧分类导航（外观显示 / 通用与代理 / 多节点与同步 / 受管引擎高级 / 实验室）+ 右侧聚焦内容区；所有异步操作按钮统一接入加载动画。
- **11 国语言全量同步**：完整覆盖 `zh-CN`、`zh-TW`、`en`、`ja`、`ko`、`vi`、`es`、`pt`、`ru`、`fr`、`de` 并新增占位符自动化守卫。

### 修复 (Fixed)

- 修复 Windows Terminal (`wt.exe`) 启动参数缺失导致的 `0x80070002` 错误，以及 Windows `.exe > .com > .cmd > .bat` 探测优先级与 `cmd /d /c` 版本读取问题。
- 修复 Ubuntu 24.04 下长 PEP 668 报错被截断导致 `uv` 建议无法触发的问题，以及 `uv` 首次安装后冷启动探版本和 PyPI 大 JSON 查询偶发超时问题。
- 修复严格 JSONC/YAML 损坏防覆盖、Windows 原子替换、WSL UNC 路径回退与多处历史模块向 Switch Hub 路由泄漏的问题。

### 验证 (Testing)

- **本地全量 CI 门禁**：Rust `cargo fmt --check`、`cargo clippy --locked --all-targets -- -D warnings`（0 警告）、`cargo test --locked`（466/466 通过）；Node 全量回归 `tests/*.test.js`（1,639 通过 / 0 失败 / 3 跳过）；Pi 1.5.2 真实运行时协议验收通过；`npm run build` 生产构建通过。
- **跨平台真机隔离实测**：在 Linux x64、macOS Apple Silicon (arm64) 与 Windows x64 完成纯净沙箱内真实 `install -> detect -> check_update -> upgrade -> reinstall -> uninstall` 全生命周期端到端与配置无损验证。

## [0.22.14] - 2026-12-16

> 本版本汇总自 `v0.22.5` 以来累积的公开变更。

### 新增 (Added)

- 官网账户：连接 `claw.qt.cool` 账号后，可查看账户积分、使用记录与邀请奖励，并在内置助手和各内核中使用官方模型；自有 Key、普通配置与用户自建、手改及 Agent 专属模型配置保持独立。
- 官方模型接入：OpenClaw、Hermes、DeepSeek Harness、OpenCode、Pi 支持官方模型通道；桌面 OpenClaw 支持把官网模型作为普通 provider 一键接入、刷新和断开，本机代理端口与令牌在重启后继续有效。
- 创作中心支持 MiniMax-H3 文生图：支持标准版与 Highspeed，单次提交并提供至少 600 秒等待时间；混合批次保留可用图片并列出失败图片编号，同时按响应格式保存 JPEG、WebP 或 PNG。
- 模型预设新增 Requesty OpenAI 兼容网关，以及 MiniMax-M4（1M 上下文，OpenClaw 与 Hermes 国际/中国区 API Key 预设可选）。

### 兼容性 (Compatibility)

- OpenClaw 官方与汉化默认安装版本更新至 `2026.11.5` 和 `2026.11.5-zh.1`。修复汉化版启动时定位工作区模板的问题；Gateway 明确报告聊天组件仍在启动时，面板使用同一幂等键重试首条消息。
- DeepSeek Harness 稳定线升级至 `0.2.2-rc.1`，同步 Node.js `>=24.9.0` 和 `dsh-llm` 路径；OpenCode 受管版本更新至 `1.19.6`；Pi 受管运行时固定验收版本升级至 `1.5.2`。
- Hermes 固定版维持 `0.21.5`；上游新版安装器参数与 Windows 安装流程尚未适配，不自动升级已有运行时。

### 变更 (Changed)

- Windows 版 Gateway 优先通过 OpenClaw 官方 `gateway install / start / status / stop` 注册和管理计划任务，官方服务不可用时回退旧的隐藏启动方案；日志读取统一兼容 UTF-8、UTF-16 与 GBK。
- 官网账户页重构会员信息与快捷操作布局，优化「下一步」说明；整理模型接入入口、Telegram 社群入口、演示素材与多语言资源。

### 安全与可靠性 (Security)

- 更新桌面依赖 zip、Rustls、Tauri 及前端 Vite，保留 HTTPS 证书与主机名验证；桌面热更新和静态文件服务增加入口、路径及临时目录校验，失败时保留或恢复可用版本。
- OpenClaw 渠道插件安装按面板选定的 npm 来源解析；Hermes Dashboard 的停止、卸载与并发启动只操作当前面板持有的进程，外部服务接管端口后继续运行。

### 修复 (Fixed)

- 修复官网账户本地退出后的错误提示、重连真实原因透出、待确认连接清理及与官网的秒级时钟偏差误报，并补充错误横幅重试入口。
- 修复 Windows Gateway 日志共享冲突、启动诊断乱码，以及官方服务已拉起但 PID 查询失败时重复回退启动的问题。
- 修复实时聊天第一次点击发送箭头偶尔无效的问题；桌面 OpenClaw 使用官方普通模型时，连续多轮聊天可保留分块文本历史。
- 桌面 TLS 依赖修复需要安装完整客户端；仅更新前端热更新包不会更新本地 TLS 库。

### 验证 (Testing)

- 增加真实 Rustls 加密层负向回归及本地 HTTPS 传输验收，覆盖正常握手、完整回复和证书拒绝；不改变内核推荐版本。
- OpenClaw 官方与汉化版已在 Linux x64 验证安装、配对、首聊、历史回读和停止；微信渠道插件 `2.4.9` 在 Linux amd64 发行镜像完成安装、启用与载入。
- DSH 已在 Windows x64 验证内嵌工作台与回环模型对话；OpenCode 已在 Windows/Linux x64 验证安装、工作台、回复与停止清理；Pi 1.5.2 的隔离与 Windows Tauri 验收覆盖流式回复、模型切换、审批、取消、历史恢复和项目隔离。
- MiniMax H3 媒体任务通过本地模拟服务验证 URL、base64、格式识别、部分成功与失败收口；未进行真实 H3 在线生成。

## [0.22.13] - 2026-10-21

### 新增 (Added)

- 桌面 OpenClaw 支持将官网模型作为普通 provider 一键接入，用户可在 OpenClaw 的模型列表中选择，并在实时聊天中使用。
- 本机官方代理的端口与接入令牌持久化，客户端重启后接入配置继续有效；普通 provider 请求不再需要私有请求头。

### 重构 (Changed)

- 移除 OpenClaw 官方独立会话入口与模型配置页的官方卡片，官方模型回归普通模型使用方式。
- 账户页新增 OpenClaw 官方模型接入卡，支持查看状态、一键接入、刷新和断开。

### 验证 (Testing)

- Node 回归（含官方模型接入契约测试）、Rust fmt / clippy / check 与三平台 CI。

## [0.22.12] - 2026-10-21

### 修复 (Fixed)

- 修复与官网连接时因本机与服务器存在秒级时钟偏差而误报“连接信息异常”的问题：有效期窗口判断增加 5 秒容差；偏差超出容差时明确提示校准系统时间。

### 验证 (Testing)

- 全量 Node 回归、Rust fmt/clippy/check 与三平台 CI。

## [0.22.11] - 2026-10-20

### 修复 (Fixed)

- 重连失败时不再统一显示“连接响应异常”：透出官网返回的真实原因（如已有连接待确认、连接频繁），并补充对应文案。
- 发起登录前清理上一次失败留下的本机待确认连接，避免占用官网 pending 名额导致反复失败。
- 「仅退出本机 / 退出账户」后的撤销待确认状态不再重复显示红色错误。

### 验证 (Testing)

- 全量 Node 回归、Rust fmt/clippy/check 与三平台 CI。

## [0.22.10] - 2026-10-20

### 优化 (Changed)

- 官网账户页会员视图重排：账户信息与快捷操作合并为紧凑头部，积分、使用中预估与服务分组改为指标行；积分按千分位展示并限制两位小数。
- 「下一步」说明改为默认折叠，减少长文案对首屏的占用。

### 验证 (Testing)

- 全量 Node 回归与三平台 CI。

## [0.22.9] - 2026-10-20

### 变更 (Changed)

- Windows 版 Gateway 启动改用 OpenClaw 官方服务方案：优先通过官方 gateway install / start / status 注册并启动计划任务（隐藏 VBS 启动器），沿用官方 Gateway 日志；官方服务不可用时自动回退旧的隐藏启动脚本。
- 停止 Gateway 时优先调用官方 gateway stop，保留端口/PID 兜底，兼容旧版本启动的实例。
- 启动失败诊断会附带官方 Gateway 日志末尾内容，继续使用 UTF-8/UTF-16/GBK 统一解码。
- 修复官方服务已拉起但进程 PID 查询失败时误判超时、继而重复回退旧脚本造成重复启动的问题；端口可达即视为启动成功，失败分类区分“可回退”与“已被服务接管”。

### 验证 (Testing)

- 新增官方服务契约回归：校验官方命令调用、旧启动回退、PID 兜底与日志解码；全量 Node 回归与三平台 CI。

## [0.22.8] - 2026-10-20

### 修复 (Fixed)

- 修复「仅退出本机」后账户页持续提示“官方服务暂不可用”的问题：本地退出不再被标记为错误状态，服务器撤销由待确认提示单独展示；未登录账户恢复时清理残留错误。
- 完善账户错误提示：补充网络中断、官网登录配置异常、安装占用、系统时间异常等错误码文案；未知错误保留原始错误码，错误横幅新增「重试」按钮用于恢复账户状态。

## [0.22.7] - 2026-10-20

### 修复 (Fixed)

- 修复 Windows 上 Gateway 启动失败并提示“另一个程序正在使用此文件”的问题：启动脚本不再与父进程已接管的日志句柄重复重定向，改为继承标准输出/错误写入 gateway.log 与 gateway.err.log。
- 修复 Gateway 启动诊断把 GBK/UTF-16 日志显示成乱码的问题：日志摘录、日志查看与 Web 模式后端按 UTF-8 → UTF-16 → GBK 顺序解码。

### 验证 (Testing)

- 更新 Gateway 启动诊断回归：校验启动脚本不重复重定向日志文件、日志尾部经统一解码；全量 Node 回归与三平台 CI。

## [0.22.6] - 2026-10-20

### 新增 (Added)

- 官网账户：连接 claw.qt.cool 账号后，可在内置助手与各内核中直接使用官方模型，查看账户积分、使用记录与邀请奖励；自有 Key 与默认配置保持独立。
- 官方引擎接入：OpenClaw、Hermes、DeepSeek Harness、OpenCode、Pi 支持官方模型通道，连接一次即可在各内核选择官方模型。
- Gateway 官方代理：新增官方 Gateway 代理与设备校验，官方模型请求可经本机 Gateway 转发；不影响自有 Key 与本地配置。
- 界面与社群：完善官网账户入口、邀请弹窗与关于页，新增 Telegram 社群入口与官网链接。

### 变更 (Changed)

- 整理模型接入入口与相关文案，保留普通服务商预设与用户已配置的 Provider，旧配置、密钥与模型保持可用。
- 更新演示图片与视频，整理翻译源与语言包。

### 验证 (Testing)

- 新增语言源与生成文件一致性校验；全量 Node 回归、Rust 格式/编译/Clippy/单测与三平台 CI 通过。
- 本版本合并维护分支，升级不改变已安装内核与本地配置。

## [0.22.5] - 2026-10-18

### 修复 (Fixed)

- 修复 Windows 后台命令反复弹出终端的问题：统一隐藏内核状态探测、命令路径查询及安装、启停等辅助进程窗口，保留标准输出、错误日志和原有超时。
- Windows Gateway 普通启动不再创建可见终端，启动失败继续通过面板诊断与日志展示；不影响用户显式打开外部应用。
- 关于页的社群交流新增 Telegram 群按钮和本地二维码，使用同一官方邀请链接；点击二维码或按钮在浏览器打开，保留现有社区入口。

### 验证范围 (Testing)

- 补充后台命令隐藏策略、实际自有子进程控制台可见性及 Telegram 页面回归；后台隐藏不等于完成各内核全部功能的原生界面验收。
- 本次为界面和后台进程热修复，不合入未完成验收的 Hermes 升级候选，不改变内核推荐版本或日常自动发布门禁。

## [0.22.4] - 2026-10-16

### 兼容性 (Compatibility)

- 经维护者单独批准，适配官方 OpenClaw `2026.10.4`，同步新安装推荐、发行 Docker、Linux 安装脚本和文档；保留已安装内核，不自动升级用户运行时。
- 保留新旧内核的 Gateway 协议 3/4、v3 设备签名和现有认证/配对边界；汉化版固定目标不变。
- Pi 实验引擎推荐升级至 `1.3.0`，保留离线 RPC、私有模型凭据、只读工具与审批边界；已安装内核仍由用户显式更新。
- OpenCode 初始安装目标升级至 `1.19.2`，兼容新旧原生工作台的路由、偏好、草稿、图标及 Markdown Worker，Web 嵌入继续使用不透明来源沙箱。
- DSH 预览目标升级至 `0.2.1-alpha.4`，默认通道仍为 `0.2.0-rc.2`；私有安装器固定 pnpm `11.28.5`，不依赖或修改全局 pnpm。

### 修复 (Fixed)

- 修复 Agent 默认设置与现代所有权配置冲突的问题：新内核仅修改系统任务归属，保留会话存储、渠道与权限；Web 和桌面写入合并后同步清理退役标记，旧版配置保留原协议（#342）。
- 修正微信插件 `2.4.9` 的已核实兼容范围和真实 npm 安装的宿主版本识别；未核实的新插件不提示自动降级，不自动同意安装能力，本次修复仅涉及兼容状态（#345）。
- Hermes Dashboard 显式使用本实例配置端口，不再把其他实例的全局进程状态当作当前服务在线；保留本机监听、不自动打开浏览器和原就绪时限。
- Hermes 状态检测优先使用 `--version` 快速入口，仅不支持时回退旧子命令；Web 与桌面保持一致，避免无效 CLI 启动拖慢轮询。
- 修复 Hermes 官方无 Dashboard 进程的输出被 `running` 一词误判为在线的问题；成功的状态命令不再重复探测，帮助文案或端口文本不再当作运行证明。
- 维护 CI 补齐 OpenCode、DSH 默认及预览的独立容器实装门禁，保留 OpenClaw/Hermes 原有验收；每项回读真实非特权隔离事实，不增加凭据或开启自动 AI/PR。
- 修复 Hermes 聊天输入文字后发送按钮未启用的问题，保留原有发送状态和连接检查。
- 面板退出登录或认证配置变更后，及时撤销 DSH/OpenCode 内嵌能力及已有连接；无效退出请求不撤销其他会话。
- Web 后端读取 Gateway 首帧时正确处理关闭帧、Ping/Pong 和 HTTP Upgrade 同包数据，保留关闭状态码与原因；避免启动阶段的关闭帧被当成 JSON 或漏读 challenge，并及时清理读取监听。
- 修复 OpenCode 原生页面可打开却因生产服务器预检头或上传流重建而发送失败的问题；直接打开能力文档同样保持响应级沙箱隔离。
- OpenCode 冷启动的草稿事务按读写冲突有界排队，避免原生页面突发请求触发并发上限；父桥事务、数据配额与超时限制保持不变。
- OpenCode 偏好保存失败时显示可见错误并回退未保存的镜像；刷新时释放旧文档事务，草稿使用独立命名空间和原生原子提交，不读取面板存储。
- 补齐精简 Linux 镜像中受管 Node 需要的原子操作库；各引擎使用独立运行时，不因损坏的 Hermes PM 记录阻断其他引擎。

### 维护设施 (Maintenance)

- 新增独立的 Hermes 手工资格验收：可信 main 工具校验精确候选 SHA，使用一次性 Windows runner 和非特权 Linux 容器，保留原始安装阶段、两轮长会话及进程/端口清理证据；Web 通过不冒充原生 Tauri 通过。
- 修复新 Pi 在 Linux 把进程标题改成 `pi` 后被真实运行验收误判为无子进程的问题；仅在父进程、Node 执行文件、工作目录和私有配置同时吻合时计为受管进程，继续校验实际停止。
- 本机定时维护按用户委托自主复核技术风险、隔离适配和真实验收；GitHub 控制器 AI/PR/自动发布开关继续关闭，发布仍受同提交 CI、完整门禁与每日上限约束。

## [0.22.3] - 2026-10-16

### 维护设施 (Maintenance)

- 修复只读取最终 Release 简述导致跨版本认证、执行和网络边界变更漏判的问题；补充完整 Changelog、分片索引、缺片、外域引用及材料完整性检查，证据不完整时按高风险处理。
- 巡检报告保留审查版本区间、精确 tag、材料 hash 与全文指纹，避免摘要之外的变更或等价版本排序影响失败候选拦截。

### 兼容性 (Compatibility)

- 经维护者单独确认，将新安装的官方 OpenClaw 推荐版本从 `2026.9.8` 调整为 `2026.10.3`；同步发行 Docker、Linux 安装脚本和文档示例，不自动升级用户已安装的内核。
- 保留 Gateway 协议 3/4 与 v3 设备签名、现有认证/配对策略；Node 要求仍按内核元数据检测，汉化版及其他引擎的固定目标不变。
- GitHub 维护控制器的 AI 候选、PR 与自动发布开关继续关闭；其他高风险更新仍需单独确认，不沿用本次 OpenClaw 批准。

## [0.22.2] - 2026-10-16

### 维护设施 (Maintenance)

- 新增每日上游版本巡检、Issue/PR 增量及历史积压整理、风险分级和幂等通知；支持隔离 AI 候选、补丁门禁、三平台回归及只读验收器容器门禁，通过后可配置创建草稿 PR。第一阶段不自动合并、打 tag 或发布。
- 新增可重复控制器黑盒 E2E、真实运行时 HTTP 验收及证据报告；数据不足或测试缺失时停止自动适配，不把局部通过标为完整兼容。
- 新增独立于 AI 的 OpenClaw/Hermes 手工基线容器验收入口；日常本地 Codex 维护按同一 SHA 的三平台 CI 与真实运行证据决定低风险发布，高风险保留确认。

### 安全 (Security)

- CI 与 Release 测试/构建默认仅授予源码读取权限，checkout 不保留 GitHub 凭据；仅独立发布 job 保留上传产物及写入发布清单所需权限。

### 修复 (Fixes)

- 修复 OpenCode Web 内嵌代理丢弃未改写压缩响应编码头的问题；上游优先请求 identity，需改写的压缩文本有界解压后再处理。
- 修复普通长 Issue/评论/评审被静默截断或阻塞日常巡检的问题；完整材料先脱敏再按 UTF-8 分片，摘要引用、全文与分片 hash 可回读，硬预算和缺片仍失败关闭。
- 补齐 Linux 最小容器中的端口与进程诊断工具，保证 Gateway 实际 PID 识别和停止管理，而非仅显示端口在运行。
- 修复 Hermes Web 模型配置回读被语音识别/辅助模型子配置覆盖的问题，按 YAML 顶层模型读取并保留原文件。
- 修复 Web 端 OpenClaw 首次加载插件超过 10 秒被提前报为启动失败的问题；保留异步、有界等待与增量错误日志，不重复启动进程。

## [0.22.1] - 2026-10-09

### 文档 (Documentation)

- 重整多引擎、模型渠道、OpenCode、Pi 与 Linux/Docker/ARM 部署文档，明确官方 OpenClaw 默认基线、显式同步、服务器端运行边界及实验版能力范围。
- 新增文档导航与英文 Pi 指南，更新贡献、发版和安全政策说明。

### 兼容性 (Compatibility)

- DeepSeek Harness 保持 `0.2.0-rc.2` 稳定版默认目标，同时加入 `0.2.1-alpha.2` 显式测试通道；Web 与 Tauri 安装链均支持安装、版本回读和切回稳定版。

## [0.22.0] - 2026-10-09

### 新增 (Features)

- 新增 Pi 实验引擎：受管安装、固定验证版本更新、卸载保留数据、独立运行配置页与全高聊天工作台，不依赖 OpenClaw Gateway。
- 统一模型渠道支持同步到 Pi，保留模型名称、上下文及输出上限；支持会话内切换模型、流式回复、停止生成和历史恢复。
- 接入 Pi 原生 select/confirm/input/editor 交互，写入文件与执行命令逐次审批；默认只读工具，私有配置隔离、日志脱敏。

### 修复 (Fixes)

- 草稿按实例与会话隔离；配置页往返和刷新恢复，发送失败不覆盖后来输入的新草稿。
- 历史会话保持自己的项目目录与工具权限，新默认配置不关闭其他会话；修复追问覆盖会话标题。
- 移除 500 条会话索引截断，恢复遗漏 JSONL 的合法历史入口；增加搜索、分批展示、后台审批提醒及指定会话进程关闭入口。
- 临时连接失败进行有界退避重试并回读状态，禁止自动重放任务；避免旁路会话列表读取失败被误报为发送失败。
- 工具守卫规范化私有目录真实路径，兼容 macOS 临时目录别名和 Windows junction，防止路径别名导致私有目录识别失效。

### 测试与边界 (Testing)

- 构建间接依赖 source-map-js 锁定至 1.2.2，修复 GHSA-68fv-2mgg-jv7q；未升级 Vite 或其他框架。
- 三平台 CI 和发布前门禁增加真实 Pi 1.1.0 RPC 验收，仅使用本地模拟 Provider，覆盖流式完整性、模型切换、审批、取消、项目隔离和历史恢复。
- Pi 继续标记实验版；思考档位、运行中排队/steer、附件、压缩/分支、Skills/MCP 等完整对标能力尚未开放。工作目录不是操作系统沙箱。

## [0.21.9] - 2026-10-08

### 兼容性 (Compatibility)

- 官方 OpenClaw 稳定基线更新至 2026.9.8；默认安装、部署脚本与 Docker 镜像同步，保留旧版协议及汉化版选择，不自动升级现有运行时。
- Hermes 稳定安装目标更新至 0.21.5（v2026.9.24），固定源码提交和安装器校验；适配新版受管 Python/Node 与安装阶段顺序。
- DeepSeek Harness 更新目标为 npm 推荐的 0.2.0-rc.2，仍标记为预发布版；不默认切换到 OpenClaw beta 或 DSH alpha。

### 修复 (Fixes)

- 修复 Hermes 能力接口认证与 Web handler 方法绑定，恢复启动和聊天链路。
- Hermes 原生 YAML 端口、环境变量端口按正确优先级探测；旧面板端口别名迁移为原生字段，保留原字段及备份。启动守护保留 host、port、嵌套选项和其他平台配置。
- 多 Gateway 看板识别新共享宿主及命名 Profile 的宿主记录，使用实际监听端口，避免重复启动和按进程名批量结束其他实例。
- 修复 DSH 新版登录的相对根目录跳转识别，继续限制认证 Cookie 和跳转目标；验证内嵌工作台模型切换及刷新保留选择。
- 修复 Docker 构建输入遗漏引擎后端模块、共享库和版本策略，排除本机测试运行时与依赖缓存。生产 Node 升至 OpenClaw 要求的 24.16.0。

### 测试与验证 (Testing)

- 增加端口环境回退、旧端口迁移、共享宿主发现、认证、Web 方法绑定及 Docker 打包回归。
- 实际 OpenClaw Gateway 握手和配置读回、Hermes Profile/共享宿主/模型对话/服务启停、DSH 内嵌模型切换及流式对话通过隔离验证；聊天使用本地测试模型。
- 新增独立的手动 Runtime Compatibility 工作流，验证实际 Docker 镜像的 Web 健康、配置校验与 Gateway 握手。现有三平台 CI 门禁保持不变。
- 版本与验证范围见 `docs/compatibility-2026-10-07.md`；真实渠道账户、真实付费模型和预发布 beta/alpha 不纳入本次端到端验收。

## [0.21.8] - 2026-09-15

### 修复 (Fixes)

- 实时聊天接入 OpenClaw `question.requested` / `question.resolved`、`question.list` 和 `question.resolve`：支持单选、多选、自由输入、逐题填写及取消，刷新或重连后恢复待答问题。
- 等待人工回答时暂停输出超时和托管续发；答案提交失败保留草稿，过期及其他客户端已处理的问题同步关闭。旧内核按 RPC 能力降级。
- 仅当前会话的工具活动延长空闲计时；正常卡死仍有超时检测，避免后台其他 Agent 干扰当前会话。
- 修复最终回复仍沿用最后一帧 delta 的截断：收到 final 后使用其权威全文渲染和保存。
- 敏感配置提问提示转到 OpenClaw 原生面板处理，不经普通聊天输入或本地历史保存密钥。

### 测试与验证 (Testing)

- 新增 22 项交互提问与聊天超时回归测试，覆盖三题答案、重连恢复、提交失败重试、跨会话隔离、旧内核降级和 final 全文保存。
- 官方 OpenClaw 2026.9.4 隔离浏览器验收通过真实提问、答案提交与回读、刷新恢复、过期关闭；实际待答 212 秒未误报输出超时。验收范围与未覆盖平台见 `docs/chat-question-compatibility-2026-09-15.md`。

## [0.21.7] - 2026-09-14

### 兼容性 (Compatibility)

- 适配 OpenClaw 2026.9.4 的 Node.js 版本要求、npm 渠道插件安装来源确认和原生插件注册表；保留旧版协议与插件目录检测。
- 核对 Hermes 0.21.2（v2026.9.11）的模型/Profile 配置与 Windows/Linux 安装器阶段协议；默认稳定版本暂不切换，完整升级验收另行执行。
- DeepSeek Harness 受管目标升级至 0.1.5-rc.2（候选版），适配新版会话认证与 Typert RPC，保留旧版 RPC 分支。运行与配置页增加显式更新入口，不自动降级较新版本。

### 修复 (Fixes)

- 修复渠道插件包名重复拼接版本（`@latest@版本`）与汉化版本错误截断官方修订号，独立插件不跟随内核版本锁定。
- Web 渠道安装改为异步执行并实时显示日志；安装结束必须回读插件文件，失败保留实际错误，防止安装卡住面板或虚报成功。
- 修复新旧插件目录、QQ manifest ID 与内置插件检测；共享配置的并发安装互斥，重复安装保留现有插件。
- 补齐 Web 微信安装/更新及渠道登录操作；微信按宿主版本选择精确兼容版本，并核对安装后实际版本，不再预先删除插件与账号配置。登录二维码使用本地 CLI 矩阵，不向外部二维码服务传递登录链接。
- 按微信官方文档补齐新旧版本线、`wechat` 别名、重启入口和扫码后待就绪提示；未知版本不自动更新或显示已兼容，手动命令同样固定兼容版本。
- 飞书新安装使用官方 `@openclaw/feishu`，保留已有 Lark 实现；桌面保存不再强制禁用官方插件。补充 Zalo Personal 扫码入口。
- 修复 DSH 启动后 401 误报失败、内嵌页面资源路径导致白屏；启动认证信息仅保留在内存，代理剥离面板凭据，日志隐藏启动令牌。
- DSH 新版使用官方网页目录选择器启动叠加层，远程用户无需操作服务器系统窗口；不修改用户 Profile。错误信息保留展示，认证失败的受管进程仍可停止。

### 适配边界 (Known limitations)

- 本版不代表全部消息渠道端到端验收完成。QQ Bot 2.0 的插件 ID/账号规则、腾讯元宝与 Zalo ClawBot 专属向导仍在适配中。
- OpenClaw/Hermes 默认稳定基线保持不变；DSH 目标 0.1.5-rc.2 是候选版，不自动升级用户运行时。
- 微信等渠道完成安装、配置与 Gateway 接口验证，真实账号扫码/收发、多账号隔离及全部平台实机验收尚未覆盖。

### 测试与验证 (Testing)

- 官方 OpenClaw 2026.9.4 + Node 24.16.0 隔离实测通过协议 4 握手及主要只读 RPC；LINE、IRC、微信插件完成真实安装和状态回读，安装期间 Web 健康接口持续响应。
- 微信 Web 页面完成真实版本检测、精确版本重装和回读；飞书、Zalo、Zalo Personal 完成真实安装，四类渠道配置通过官方 CLI schema 校验。验收范围与未覆盖项目见 `docs/compatibility-2026-09-14.md`。
- DSH 0.1.5-rc.2 隔离实测通过安装、模型与上下文参数同步、网页选工作区、切换模型、内嵌流式对话（本地测试接口）、重装和重启后配置回读；详见 `docs/deepseek-harness-compatibility-2026-09-14.md`。

## [0.21.6] - 2026-09-02

### 兼容性 (Compatibility)

- **官方 OpenClaw 稳定基线升级到 2026.8.2** — 安装向导、Linux 一键部署与 Docker 镜像默认使用官方 `openclaw@2026.8.2`；继续保留 8.1 起的 `agents.entries`、模型策略和 Gateway challenge 时间戳兼容逻辑，并保持对旧版内核的协议范围兼容

### 修复 (Fixes)

- **仪表盘实时刷新 WebSocket 状态** — Gateway 握手完成后立即把“握手中”更新为“已连接”，无需切页或手动刷新

### 测试与验证 (Testing)

- 官方 npm `openclaw@2026.8.2` 隔离运行时通过配置 schema、Agent 注册表、协议 4 Gateway 握手、health/status、消息渠道、路由地图、梦境模式与真实本地模型对话回归

## [0.21.5] - 2026-09-01

### 修复 (Fixes)

- **修复 OpenClaw 2026.8.1 WebSocket 远程 Origin 拒绝** — Web/Ubuntu 代理不再把浏览器公网或局域网 Origin 直接传给本机 Gateway，统一使用受面板 Session 保护的 loopback 上游来源，实时聊天、路由地图、渠道运行态与梦境模式恢复连接
- **阻止 Web 前后端混装** — `/__api/health` 返回后端版本和 API 契约版本；浏览器检测到只替换 `dist/` 导致版本不一致时停止加载，并明确提示安装完整 Web 包

### 改进 (Improvements)

- **区分完整 Web 包与桌面热更新包** — Release 中 `web-x.y.z.zip` 改为可独立运行的完整 Node Web 服务端包，`frontend-hot-update-x.y.z.zip` 仅保留给桌面端前端热更新，避免用户误装

## [0.21.4] - 2026-09-01

### 修复 (Fixes)

- **兼容 OpenClaw 2026.8.1 Gateway 新握手** — Web、桌面端、实时聊天和聊天诊断统一复用 `connect.challenge.ts` 完成 Ed25519 设备签名，修复官方 8.1 运行正常但 ClawPanel 报“设备签名失败/内核过旧”的问题
- **继续兼容旧版 Gateway** — 旧版 challenge 未提供时间戳时回退客户端当前时间，并保持 `3..4` 协议协商范围；Token 与 Password 认证按 7.1/8.1 共同签名契约处理
- **纠正连接错误诊断** — 设备签名、Nonce、Public Key 错误不再误判为协议版本过旧，只有明确的协议协商错误才提示升级内核

### 改进 (Improvements)

- **稳定版默认使用官方原版** — 安装向导、未知来源升级、Linux 一键部署和 Docker 镜像默认使用官方 `openclaw@2026.8.1`；汉化版 `2026.7.1-2-zh.1` 继续作为明确选项，已有汉化安装不会被强制切换
- **增加真实 Gateway 握手回归工具** — 新增隔离设备密钥的 smoke 脚本，可分别验证官方/汉化版以及 Token/Password 认证，不读取或输出用户密钥

### 测试与验证 (Testing)

- 官方 `openclaw@2026.8.1` 完成 Token 与 Password 两种真实 Gateway 握手；汉化版 `@qingchencloud/openclaw-zh@2026.7.1-2-zh.1` 完成 Token 握手，三组均协商到协议版本 4
- Node 全量测试、Rust 单元测试、生产构建、格式检查、编译检查、Clippy 严格门禁和 Linux 部署脚本语法检查通过

## [0.21.3] - 2026-08-31

### 兼容性 (Compatibility)

- **适配 OpenClaw 2026.8.1 Agent 注册表** — Web 与桌面端同时支持旧版 `agents.list[]` 和新版 `agents.entries.{id}`，Agent 列表、增删改、身份、模型、Workspace、Memory 与 Skills 均按当前内核配置形状读写，并为多 Agent 配置维护 `ownership: "explicit"`
- **清理 8.1 退役配置字段** — 校准、普通保存、Docker 节点同步和已有配置回读会按已安装内核版本移除 `commands.ownerDisplay*` 与 `gateway.controlUi.allowInsecureAuth`；旧汉化内核继续保留原字段，避免两套严格 schema 互相污染
- **适配 8.1 模型策略语义** — 保留 `agents.defaults.models` 作为模型元数据；仅在用户已经启用显式 `modelPolicy.allow` 时同步白名单，避免把新版默认的 allow-any 配置意外收紧
- **Web 端补齐 OpenClaw Doctor** — Web/Ubuntu 可直接执行当前绑定 CLI 的诊断与修复；8.1 自动使用非交互迁移参数，Web 改为异步子进程并将迁移超时提升至 120 秒，桌面端同步提升超时
- **官方稳定版基线更新** — 官方 OpenClaw 推荐版本更新为 `2026.8.1`；汉化版继续保持当前已发布的 `2026.7.1-2-zh.1`，避免向旧内核写入新版配置形状

### 测试与验证 (Testing)

- 官方 npm `openclaw@2026.8.1` 隔离运行时完成旧 `agents.list` → 新 `agents.entries` Doctor 迁移、配置回读、Gateway 启动、HTTP 200、CLI health 与 RPC status 验证；ClawPanel 直接生成的 8.1 keyed 配置通过官方 schema 校验
- 当前本机汉化版 `2026.7.1-zh.2` 隔离配置继续通过旧 `agents.list` schema 校验
- `node --test tests/*.test.js`：597 项，596 passed、1 项 POSIX 用例在 Windows 跳过；Rust `cargo test --locked`：363 passed；生产构建、格式检查、编译检查和 Clippy 严格门禁通过

## [0.21.2] - 2026-08-26

### 修复 (Fixes)

- **Gateway 缺失依赖可直接定位** — 启动诊断会识别 `Cannot find package` / `MODULE_NOT_FOUND`，明确显示缺失的 OpenClaw 运行依赖，不再让用户把 npm 安装损坏误判为模型、端口或 API Key 问题
- **OpenClaw 安装完成后校验运行依赖** — Web 与桌面安装器除版本检查外，还会核对主包声明的全部直接运行依赖；镜像源返回不完整安装时自动切换 npm 官方源重装，避免“安装成功但 Gateway 无法启动”

### 改进 (Improvements)

- **诊断窗口支持一键修复** — 对可修复的运行依赖缺失提供“一键修复 OpenClaw”，保留现有配置、强制重装当前稳定版、完成依赖校验并自动重新启动 Gateway
- **修复流程保持安装模式** — 自动识别官方版、汉化版以及 npm/standalone 来源，优先沿用当前运行模式和 ClawPanel 绑定的稳定版本

### 测试与验证 (Testing)

- 使用用户实际反馈的 `@openclaw/ai` 缺失日志补充诊断回归；Web 与 Rust 后端均覆盖不完整 npm 依赖树拒绝、完整依赖树通过和镜像失败切换官方源
- `node --test`：589 项，588 passed、1 项 POSIX 用例在 Windows 跳过；Rust `cargo test --lib`：360 passed；生产构建、格式检查和 Clippy 严格门禁通过

## [0.21.1] - 2026-08-25

### 修复 (Fixes)

- **启动卡顿与重复拉起保护** — 首屏改为按需加载当前语言、合并仪表盘并发刷新，Windows 僵尸 Gateway 扫描移至后台；Web 与桌面端统一串行化 Gateway 启停操作，避免多个入口同时唤起 OpenClaw
- **Gateway 启动错误可见** — 启动失败、超时和自动修复失败会保留本次新增的 stderr，并在仪表盘、服务页和设置页展示可复制的诊断信息；用户启动失败后守护进程保持停机，避免后台反复重试

### 改进 (Improvements)

- **Hermes 稳定版升级到 0.20.5 / v2026.8.19** — 安装与更新改用官方源码安装器，并固定发布标签、提交 SHA 和安装脚本校验值，避免继续使用新版已经禁止的 `uv tool install git+...` 构建路径
- **Hermes 生命周期更可控** — Web 与桌面端统一管理源码目录、虚拟环境和安装缓存；更新继续跟随 ClawPanel 选定的稳定版，卸载只清理由面板创建的进程和运行时，默认保留用户配置、会话与数据

### 兼容性 (Compatibility)

- **适配 Hermes 0.20.5 CLI 与 Profile 输出** — 版本检测兼容新版 `hermes --version`，Profile 列表支持显示名、canonical id 和 Distribution 列
- **模型渠道与 Provider 对齐上游** — 更新内置 Provider 注册表，并补充 Gemini Native、OpenAI API、Fireworks、Tencent TokenHub、xAI OAuth 等新版接入方式
- **保护新版配置模板** — 模型同步只修改顶层模型路由，不再误改 `stt.local.model` 等嵌套字段；Dashboard 使用外置兼容资源，避免污染受管源码目录

### 测试与验证 (Testing)

- Hermes 0.20.5 隔离环境完成安装、重复更新、版本检测、Profile 增删改查、Dashboard/API、模型同步、Gateway 健康检查、保留数据卸载和完整卸载闭环
- 安装结果固定到提交 `fcbd1076a93841fa88855acce810e342a5b78101`，源码工作区保持干净；前端、Node 测试及 Rust 质量门禁均纳入回归验证

## [0.21.0] - 2026-08-24

### 新功能 (Features)

- **OpenCode 第四引擎** — 新增 OpenCode 管理入口、独立工作台和受管本地运行时，支持安装、启动、停止、状态检测、在线更新与一键卸载
- **面板内置 OpenCode Web 工作台** — 左侧可直接在“运行与配置”和“工作台”之间切换，用户无需单独打开 OpenCode 页面即可管理项目、会话、模型和实际编码任务
- **统一模型渠道同步到 OpenCode** — 模型渠道可同步 Provider 地址、API Key、模型列表、默认模型、上下文窗口和最大输出长度，并与 OpenClaw、Hermes、DeepSeek Harness 和助手共用同一配置入口

### 改进 (Improvements)

- **运行中无感更新** — 检测 npm 最新版本后，先在 staging 目录完成安装和校验，再备份并原子切换运行时；更新前正在运行的服务会自动停止并在成功后恢复
- **失败自动回滚** — OpenCode 更新安装、切换或重启失败时会恢复旧运行时，避免升级中断后留下不可用状态
- **Web/headless 安全集成** — OpenCode 仅监听回环地址，ClawPanel 使用短期能力令牌代理 HTTP/WebSocket；兼容 Ubuntu Web 部署和 Tauri 桌面端
- **Windows 命令兼容** — npm 安装与升级统一经 `cmd.exe` 启动，避免 Windows Node 子进程直接调用 npm 时出现 `EINVAL`

### 安全 (Security)

- **凭据与配置隔离** — OpenCode 凭据独立保存并限制文件权限，代理会剥离 ClawPanel Cookie、Authorization 和来源头，内嵌页面使用受限 sandbox
- **受管卸载边界** — 卸载会先安全停止由面板启动的 OpenCode 进程，只移除 ClawPanel 专用运行目录，并保留用户配置、凭据与工作区数据

### 测试与验证 (Testing)

- `node --test tests/*.test.js`：572 项，571 passed、1 项 POSIX 用例在 Windows 跳过
- `npm run build`：通过
- `cargo fmt --all -- --check`、`cargo check --locked`、`cargo clippy --locked --all-targets -- -D warnings`、`cargo test --locked`：357 passed
- 本地真实生命周期：OpenCode `1.18.20 → 1.18.21` 运行中更新、自动重启、运行中卸载、配置保留和重新安装全部通过
- 本地 Web Playwright：桌面端及 390px 移动端管理页/工作台通过，横向溢出与浏览器控制台错误均为 0

## [0.20.1] - 2026-08-24

### 修复 (Fixes)

- **Linux/Web 配置文件权限不再被锁死** — ClawPanel 以 root 运行并原子保存 `openclaw.json` 时，会保留原文件的 UID、GID 和权限，不再把配置替换为 `root:root + 0600`，避免 OpenClaw 原生面板和普通用户进程失去读写权限
- **桌面端与模型渠道写入保持一致** — Tauri 配置写入及模型渠道 JSON 原子替换同步保留已有 POSIX 文件元数据，新建敏感配置仍默认使用安全的 `0600`

### 兼容性 (Compatibility)

- **OpenClaw 修正版基线对齐** — 推荐稳定版更新为官方 `2026.7.1-2` / 汉化版 `2026.7.1-2-zh.1`，Linux 部署、版本策略和功能目录使用同一稳定基线

### 安全 (Security)

- **nanoid 构建依赖升级** — 锁定到 `3.3.18`，修复自定义生成器在长度为零时可能无限循环导致拒绝服务的问题；`npm audit` 当前为 0 vulnerabilities

### 测试与验证 (Testing)

- `node --test tests/*.test.js`：555 项，554 passed、1 项 POSIX 用例在 Windows 跳过；同一权限用例在 Linux 容器通过
- `npm run build`：通过
- `cargo fmt --all -- --check`、`cargo check --locked`、`cargo clippy --locked --all-targets -- -D warnings`、`cargo test --locked`：354 passed
- Linux Tauri 依赖环境：`cargo check --locked` 及 POSIX 元数据保留单测通过

## [0.20.0] - 2026-08-23

### 新功能 (Features)

- **DeepSeek Harness 第三引擎** — 新增 DeepSeek Harness 管理入口，固定安装已验收的 `@deepseek-ai/dsh 0.1.1-rc.2`，支持本地受管运行时安装、启动、停止、卸载、版本检测和端口配置
- **独立 Harness 工作台** — 左侧导航拆分为“运行与配置”和“工作台”；管理页专注运行时与 Provider 状态，工作台独立承载完整原生 Web 界面，可直接进行对话、工作区选择、模型切换和会话管理
- **统一模型渠道同步到 DSH** — 模型渠道可写入 Harness Provider、凭据引用、模型列表、上下文窗口、最大输出长度和默认模型，并通过 Harness RPC 回读确认同步结果

### 改进 (Improvements)

- **Web/headless 无需额外开放 DSH 端口** — Harness 只监听 `127.0.0.1`，ClawPanel 使用短期专用令牌代理 HTTP、WebSocket、插件和静态资源，Ubuntu Web 部署可直接在面板内使用完整工作台
- **Harness 工作台状态持久化** — 沙箱内的工作区和界面偏好通过受限存储桥接保存，重新加载 iframe 或刷新短期令牌后继续保留
- **工作台响应式布局** — 桌面端使用接近全屏的独立操作区，移动端工具栏自动换行并保留触控空间；Harness 未启动时提供明确的配置页入口

### 安全 (Security)

- **内嵌代理凭据隔离** — 代理请求会剥离 ClawPanel Cookie、Authorization、转发来源和浏览器来源头；Web iframe 使用不含 `allow-same-origin` 的沙箱，专用令牌不能调用 ClawPanel API 或访问父页面 DOM
- **受管进程边界** — 安装和卸载限制在 ClawPanel 专用运行目录，停止操作只处理面板启动且身份核对一致的进程，不会终止端口上的其它服务

### 测试与验证 (Testing)

- `node --test tests/*.test.js`：554 passed
- `npm run build`：通过
- `cargo fmt --all -- --check`、`cargo check --locked`、`cargo clippy --locked --all-targets -- -D warnings`、`cargo test --locked`：354 passed
- 本地 Web Playwright：管理页/工作台左侧切换、完整 DSH 页面、HTTP/WebSocket 代理、Provider 同步、LM Studio 上下文窗口覆盖、存储持久化、桌面及 390px 移动布局均通过，浏览器控制台错误为 0

## [0.19.2] - 2026-08-05

### 兼容性 (Compatibility)

- **OpenClaw 新版 Web 配置同步恢复** — Web/headless 保存模型 Provider 后，会同步更新 `openclaw.json` 与每个 Agent 的 `models.json`，连接信息、模型能力、上下文长度和结构化密钥保持一致；运行中的 Gateway 会在回读确认后重启加载新配置
- **Hermes Agent 新版 Profile 适配** — 同时兼容新版纯名称列表和旧版状态表格，Profile 页面可直接配置 Provider/模型，聊天页可在 Gateway 停止时直接启动

### 改进 (Improvements)

- **LM Studio 上下文长度可编辑** — 模型编辑器新增 `contextTokens` 字段，不再固定为 `50000`；保存后同步到主配置和所有 Agent，并在刷新后正确回显
- **Linux Web 自定义端口** — 原生部署支持 `CLAWPANEL_PORT` / `PANEL_PORT`，Docker 与 Compose 的监听端口和健康检查会跟随 `PORT` 配置
- **Hermes Profile 移动端布局** — Profile 操作区支持自动换行，按钮满足移动端触控高度并消除横向溢出

### 修复 (Fixes)

- **Web Gateway 探测返回 HTTP 500** — 移除 ESM 运行时残留的 `require('net')`，端口关闭时稳定返回 `false`，不再污染控制台或阻断模型保存流程
- **Docker 镜像构建和运行失败** — 复用官方 Node 镜像内置用户，避免 Alpine UID/GID 1000 冲突；补齐 Web API、运行时模块和 `public` 静态资源，生产镜像可完整构建并加载页面资源
- **Hermes Profile 信息缺失** — 修复新版 `profile list` 输出被旧表格解析器过滤的问题，并保持桌面端与 Web 端解析行为一致

### 安全 (Security)

- **PostCSS 构建依赖升级** — 锁定到 `8.5.25`，修复受控 `sourceMappingURL` 在缺少 `from` 时可能读取任意 `.map` 文件的问题；`npm audit` 当前为 0 vulnerabilities
- **Rust 网络与序列化依赖升级** — `quinn-proto` 更新到 `0.11.15`，修复乱序流重组可能造成的远程内存耗尽；`serde_with` 更新到 `3.21.0`，修复空序列或 Map 条目序列化 panic

### 测试与验证 (Testing)

- `node --test tests/*.test.js`：537 passed
- `npm run build`：通过
- `cargo fmt --all -- --check`、`cargo check --locked`、`cargo clippy --locked --all-targets -- -D warnings`、`cargo test --locked`：通过
- 本地生产 Web Playwright：OpenClaw 核心路由、LM Studio 配置同步、Hermes Gateway/Profile 和移动端布局全部通过，页面错误、HTTP 500、失败请求和控制台错误均为 0
- Linux Docker 实测：镜像构建、OpenClaw CLI、LM Studio `50000 → 196608` 写入/Agent 同步/刷新回读、自定义端口及健康检查全部通过

## [0.19.1] - 2026-07-24

### 改进 (Improvements)

- **性能优化** — 优化部分页面与配置流程的响应和交互体验
- **内容优化** — 调整界面内容与常用配置入口
- **文档调整** — 更新使用说明、多语言内容与相关文档

## [0.19.0] - 2026-07-15

### 新功能 (Features)

- **创作中心与后台生成队列** — 新增图片、视频生成和本地产物管理；提交后立即进入持久化后台队列，支持并发控制、队列状态、历史记录、重启恢复和批量连续提交
- **多服务商媒体生成** — 支持火山方舟、OpenAI / GPT 与 NewAPI / OpenAI 兼容网关，可分别配置 API Key、Base URL、图片模型、视频模型、超时和产出目录
- **统一模型渠道** — 新增统一渠道页，一处维护服务商、接口、密钥和模型列表，并显式同步到 OpenClaw、Hermes 与晴辰助手；支持从 OpenClaw 导入、在线拉取模型和未同步状态提示
- **U 盘便携模式双向迁移** — 支持迁移到便携目录及从 U 盘迁回本机；配置、Agent、记忆、模型渠道和媒体数据一并迁移，目标已有数据会先备份再切换

### 兼容性 (Compatibility)

- **OpenClaw 2026.7.1 稳定版适配** — 推荐稳定版切换到官方 `2026.7.1` / 汉化修复版 `2026.7.1-zh.2`；桌面端、Web/headless、Linux 部署与 standalone 安装统一使用同一稳定基线
- **OpenClaw 7.1 Node.js 门槛对齐** — 优先读取安装包 `engines.node`，缺少包元数据时按 `>=22.22.3 <23 || >=24.15.0 <25 || >=25.9.0` 兜底，避免误放行 Node.js 23 或过旧的 24.x
- **OpenClaw 7.1 配置契约对齐** — 旧字符串模型自动迁移为含 `id/name` 的完整对象，旧 Codex Responses API 类型迁移到正式名称；未知 API 类型和模型能力元数据继续保留
- **Hermes Agent 稳定版跟进** — 安装与升级固定到 Hermes Agent `0.18.2` / `v2026.7.7.2`，同步最新 Provider Registry，并补齐 Gateway 运行所需的 `croniter`、`httpx`、`openai`、`aiohttp`、`websockets`
- **Hermes Dashboard 兼容** — 优先使用上游 `dashboard_auth`，并提供受管 Web dist 作为 token bootstrap 兜底，桌面与 Web/headless 启动行为一致

### 改进 (Improvements)

- **模型同步改为可验证事务** — OpenClaw 只提交目标 provider 的最小补丁并回读核对；Hermes 在备份、落盘和回读成功后才标记同步完成；助手同步同样执行本地回读确认
- **模型密钥与能力字段无损往返** — 结构化 `SecretRef`、环境变量引用、上下文长度、输入能力和未知字段不会在编辑、导入或同步时被字符串化或丢失
- **OpenClaw 安装升级原子化** — npm 安装会先校验目标 Node.js 要求；standalone 归档通过 SHA-256、版本和运行依赖校验后再 staging/backup 切换，失败自动恢复旧安装
- **OpenClaw standalone 双源容灾** — 固定版本从 GitHub 下载时不再依赖 CDN `latest.json`；便携模式优先使用 U 盘内置 Node.js 与 CLI，并避免污染宿主机 PATH
- **Hermes 安装体验完善** — 安装与升级日志实时输出，支持 PyPI / Git 镜像、断点续行和可操作错误提示；环境异常时停留等待用户处理，不再自动跳页
- **Hermes 安装运行时加固** — 桌面端受管 `uv` 更新到 `0.11.28`，拒绝早于 `0.11.24` 的缓存冲突版本；wheel 元数据或分发缓存异常时自动使用隔离缓存重试，Web/headless 同步采用相同恢复策略
- **Web 自定义域名兼容** — 自动配对会把浏览器当前 Origin 增量写入 Gateway 白名单，支持 HTTPS 域名和自定义端口部署
- **初始设置页首屏提速** — 本地检测先渲染、网络版本信息异步补充，并复用启动缓存，避免 npm registry 查询阻塞首屏
- **发布流水线加固** — CI 在三平台运行锁定依赖的 Node / Rust 测试、格式、编译和 lint；tag 发布前校验版本、tag 与 HEAD 一致性，并在全平台产物成功后统一发布

### 安全 (Security)

- **桌面运行时安全升级** — Tauri 升级到 `2.11.1`，修复远程页面可能混淆 Origin 并调用本地 IPC 的问题；`tar` 升级到 `0.4.46`，修复 PAX header 解析不同步问题
- **OpenClaw 配置安全写入** — 配置修改使用备份、同目录临时文件、fsync、原子替换和回读校验；失败保留最后有效备份，避免模型配置保存导致主配置损坏
- **外部密钥引用保护** — 未改动的环境变量和结构化 SecretRef 不再阻断无关保存，也不会被当作明文写回；`file` / `exec` 引用不会被模型测试误当 API Key
- **媒体 API Key 防泄漏** — 下载产物时仅向与服务商 Base URL 同源的地址携带 Authorization，跨源重定向自动剥离密钥，并限制响应体大小与读取超时
- **助手付费生成必须确认** — 媒体生成工具默认关闭且需显式启用；图片、视频等付费请求在任何助手模式下都必须二次确认
- **便携迁移路径保护** — 拒绝父目录穿越、源目标重叠和目录链接绕过，失败迁移不会留下半成品 manifest 或覆盖现有目标

### 修复 (Fixes)

- **OpenClaw 7.1 初次安装缺少运行依赖** — standalone 激活前校验 CLI 及核心运行依赖，失败不会替换现有安装；npm 与 standalone 路径统一按目标版本检查环境
- **OpenClaw 7.1 Gateway 重载不稳定** — 配置写入交给内核 watcher 热重载，不再探测不存在的面板端口；Windows 启动终端会等待受管 Gateway 进程退出，关闭窗口即可停止服务
- **实时聊天长时间卡住** — 等待首个响应期间也可中止本次运行，输入状态变化会重新同步发送按钮；连接恢复后不会继续保持错误的禁用状态
- **模型配置破坏未知字段** — 保存和删除 provider 改为最小补丁及显式墓碑，保留其它 provider、认证资料和上游新增字段；旧模型结构会在写入前安全迁移
- **模型渠道下拉显示 `[object Object]`** — API 类型选项改为可读名称，未知类型在编辑时仍保留原值供用户确认
- **Hermes 安装 wheel 元数据无效** — 修复旧 `uv` 缓存冲突导致 `annotated-types` 报 `Metadata field Name not found`；自动升级受管运行时并在缓存异常时透明重试
- **Hermes 0.18.2 Windows 启动后端口未就绪** — 所有 Hermes 子进程显式继承 ClawPanel 管理的 `HERMES_HOME`，避免新版平台默认目录变化导致读取空配置；启动前自动补齐 API Server 开关和随机强密钥，并保留已有合格密钥与其它环境配置
- **Hermes 0.18.2 自定义模型无回复** — 旧版裸 `custom` 配置自动迁移为新版命名 Provider，继续使用用户原有 Base URL 和密钥环境变量；迁移前备份 `config.yaml`，保留其它模型及高级配置，避免请求误回退到 OpenRouter 后返回 401
- **Hermes 仪表盘误导性 9119 入口** — 隐藏默认不运行且当前安装包不提供完整页面的原生 Dashboard 外链；继续保留 ClawPanel 内置仪表盘、实时聊天及内部按需 Dashboard API 能力
- **创作中心提交后按钮一直禁用** — 后台刷新后重新定位当前表单按钮，生成完成或失败都会正确解锁；图片和视频提交不再阻塞页面等待云端任务结束
- **视频任务瞬时错误失联** — 429 / 5xx 时保留任务并继续轮询；已有服务商任务 ID 的失败任务可恢复，无法识别任务 ID 时也保留原始响应供排查
- **媒体历史膨胀与大文件卡顿** — 持久化前裁剪大体积原始响应，预览限制 64MB 并限制缓存数量；跨端视频状态解析保持一致
- **便携迁移数据和状态异常** — 媒体配置与历史跟随 OpenClaw 数据迁移，失败会显示原因并保持原目标可恢复；Web 多实例查询固定在本地执行
- **未安装时反复跳回检测页** — 安装失败不再强制重置向导；窗口聚焦只在后台更新检测结果，API Key / 配置错误改为页面内持续展示
- **默认密码无提示挡住登录** — 使用出厂密码 `123456` 时，桌面与 Web 锁定页均直接提示并预填，登录后引导立即修改
- **移动端语言菜单点穿** — 关闭状态不再拦截点击，切换语言后同步收起菜单和侧栏并更新 `html lang`
- **跨平台发布被 Tauri 版本校验拦截** — 前端 `@tauri-apps/api` 与 Rust Tauri 同步到 `2.11` 系列，并增加锁文件主次版本一致性回归测试

### 测试与验证 (Testing)

- Node.js `24.15.0` 下 `node --test tests/*.test.js`：512 passed
- Node.js `24.15.0` 下 `npm run build`：通过
- `cargo fmt --all -- --check`：通过
- `cargo check --locked`：通过
- `cargo clippy --locked --all-targets -- -D warnings`：通过
- `cargo test --locked`：351 passed
- Hermes Windows 隔离安装 smoke：使用 `uv 0.11.14 --no-cache` 完整安装 72 个依赖，`hermes version` 返回 `v0.18.2 (2026.7.7.2)`

## [0.18.5] - 2026-06-15

### 修复 (Fixes)

- **Hermes 文件管理路径安全** — 文件读写/列表入口拒绝 `..` 路径穿越，并通过 canonical path 校验新文件父目录，避免访问 `~/.hermes` 之外的路径
- **配对 token 撤销后不再复活** — 自动配对升级遇到已撤销的 operator token 时会生成新 token，不再复用带 `revokedAtMs` 的旧 token
- **Linux Gateway 清理更保守** — 清理端口占用时会先确认进程命令行属于 `openclaw gateway`，并在 `/health` 连续无响应后才终止，避免误杀同端口其他服务或健康 Gateway
- **校准不再恢复用户已删配置** — 继承模式优先使用当前非空配置，只有当前配置为空时才从 `.bak` 回退，避免旧备份把用户主动删除的 provider/channel 恢复回来

### 测试与验证 (Testing)

- 已通过 `node --test tests/calibration-source-policy.test.js tests/gateway-linux-cleanup-policy.test.js tests/patch-gateway-origins.test.js tests/hermes-web-config.test.js`
- 已通过 `npm run build`
- 已通过 `node -e "import('./scripts/dev-api.js').then(()=>console.log('dev-api import ok'))"`
- 已通过 `cd src-tauri && cargo fmt --check`
- 已通过 `cd src-tauri && cargo check`
- 已通过 `cd src-tauri && cargo test normalize_existing_pairing_rotates_revoked_operator_token --lib`
- 已通过 `cd src-tauri && cargo test select_calibration_source --lib`
- 已通过 `cd src-tauri && cargo test hermes_fs_path --lib`
- 已通过 `cd src-tauri && cargo clippy --all-targets -- -D warnings`
- 已通过 `git diff --check`

## [0.18.4] - 2026-06-15

### 兼容性 (Compatibility)

- **跟进 Hermes Agent 最新版 Web Search 策略** — Hermes upstream 已回滚无 Key 的 `parallel-free` 后端；面板不再提供或写入 `parallel-free`，Parallel 搜索统一使用需要 `PARALLEL_API_KEY` 的 `parallel`
- **补充 Hermes 最新模型候选** — Z.AI / GLM、Kimi / Moonshot、Nous Portal 与聚合服务商候选模型补充 `glm-5.2`、`kimi-k2.7-code`，减少用户手动输入新版模型名的成本

### 测试与验证 (Testing)

- 已通过 `node --test tests/hermes-web-config.test.js tests/hermes-config-page-ui.test.js`
- 已通过 `cd src-tauri && cargo test hermes_web_config --lib`
- 已通过 `npm run build`
- 已通过 `node -e "import('./scripts/dev-api.js').then(()=>console.log('dev-api import ok'))"`
- 已通过 `cd src-tauri && cargo fmt --check`
- 已通过 `cd src-tauri && cargo check`
- 已通过 `git diff --check`

## [0.18.3] - 2026-06-11

### 修复 (Fixes)

- **最新版 OpenClaw 的 Node.js 门槛兼容** — 继续保留当前稳定推荐版不变；当用户已安装 OpenClaw `2026.6.5` 或更高版本时，面板会按新版运行要求检测 Node.js `>=22.19.0`，旧稳定版不会被误拦截
- **standalone OpenClaw Node.js 检测误判** — standalone 安装会优先使用同目录捆绑的 `node` / `node.exe` 做兼容检测，避免被 PATH 中较旧的系统 Node.js 误判
- **配对修复覆盖配置风险** — Gateway 配对流程只增量写入 `gateway.controlUi.allowedOrigins`，避免用旧的全量配置快照覆盖用户刚保存的模型、认证或安全配置
- **配置写回保留深层字段** — `openclaw.json` 写回改为对象递归合并，数组与标量仍显式替换，减少升级或自动修复时丢失未知配置字段的风险

### 兼容性 (Compatibility)

- **兼容 Parallel Web Search 插件** — Web 搜索后端白名单补充 `parallel-free` 与 `parallel`，并保留 `plugins.entries.parallel.config.webSearch.apiKey` / `baseUrl` 等插件配置
- **保留 OpenClaw 新增配置项** — 支持并保留 `memory.qmd.rerank` 与 `security.installPolicy`；校准/重置配置时会继承 `memory`、`security` 等高级配置块
- **Linux 部署默认仍走稳定版** — 一键部署脚本默认安装 `@qingchencloud/openclaw-zh@2026.5.18-zh.1`，仅当检测到 OpenClaw `2026.6.5+` 时才提升 Node.js 运行门槛

### 改进 (Improvements)

- **Hermes 配置页补充 QMD 与 Install Policy** — 记忆配置新增 QMD rerank 开关，安全配置新增 Install Policy JSON 编辑入口，并保留其他高级 YAML 字段
- **第三方服务商接入规范更清晰** — 贡献指南新增 provider 接入规范，要求服务商 PR 保持中性技术接入，不夹带默认推广位或未经确认的商业宣传

### 测试与验证 (Testing)

- 已通过 `git diff --check`
- 已通过 `bash -n scripts/linux-deploy.sh`
- 已通过 `npm run build`
- 已通过 `node --test tests/patch-gateway-origins.test.js tests/node-runtime-detection-policy.test.js tests/hermes-web-config.test.js tests/hermes-memory-config.test.js tests/hermes-security-config.test.js tests/hermes-config-page-ui.test.js`
- 已通过 `cd src-tauri && cargo fmt --check`
- 已通过 `cd src-tauri && cargo check`
- 已通过 `cd src-tauri && cargo test --lib`
- 已通过 `cd src-tauri && cargo clippy --all-targets -- -D warnings`

## [0.18.2] - 2026-06-08

### 修复 (Fixes)

- **Node.js 版本过低导致 Gateway 启动失败** — 启动 Gateway 前会读取当前 OpenClaw 安装包的 `engines.node` 要求，发现 Node.js 不兼容时提前阻断并给出可执行提示，不再让用户看到后端崩溃日志
- **Windows Node.js 版本过低时升级引导不足** — 设置向导在检测到 Node.js 过低时提供一键升级入口，通过 `winget upgrade/install OpenJS.NodeJS.LTS` 安装或升级 Node.js LTS，并在升级后刷新 PATH 检测
- **自定义 Node.js 路径可选中旧版本** — 扫描和手动保存 Node.js 路径时会同步校验版本兼容性，版本不满足当前 OpenClaw 要求的路径不再允许保存
- **macOS / Linux / Web 模式缺少同等保护** — 桌面端 macOS 启动链路、Web/headless 后端 `start_service`、路径扫描和自定义路径保存均补齐 Node.js 兼容检测
- **新手引导误导用户创建 Agent** — 默认 `main` Agent 已内置可用；仪表盘新手步骤改为“确认默认 Agent”，有任意 Agent 即视为完成，不再要求用户创建第一个 Agent

### 改进 (Improvements)

- **升级弹窗体验优化** — 自动过滤 winget 进度块和旋转符号噪音；升级成功后按钮改为“完成”，并提示回到仪表盘或服务页启动 Gateway
- **跨端 Node.js 升级提示更清晰** — Windows 显示一键升级，macOS / Linux 显示各自的手动升级建议和重启/重新检测提示
- **Gateway 错误更用户友好** — 服务页会把 Node.js 版本过低错误转成普通用户能理解的升级提示
- **发布文案口径统一** — Release Notes、README、多语言 README 与部署文档统一说明 Node.js 要求，避免把 ClawPanel Web 后端的 Node.js 18+ 误读为当前 OpenClaw Gateway 的完整运行要求

### 测试与验证 (Testing)

- 已通过 `npm run build`
- 已通过 `node -e "import('./scripts/dev-api.js').then(()=>console.log('dev-api import ok'))"`
- 已通过 `cd src-tauri && cargo fmt --check`
- 已通过 `cd src-tauri && cargo check`
- 已通过 `cd src-tauri && cargo test node_requirement --lib`
- 已通过 `git diff --check`
- 已通过 `npm run tauri build`（Windows NSIS / MSI 本地打包）

## [0.18.1] - 2026-06-07

### 修复 (Fixes)

- **Windows OpenClaw 切换/升级后版本丢失** — 修复 npm 源切换时新旧包共用 `openclaw.cmd`，旧包卸载把新 CLI shim 一并删除的问题；安装成功后会重新确认 npm CLI 入口、读取版本并写入 ClawPanel 绑定
- **standalone 升级后仍使用旧 CLI** — standalone 安装完成后先校验目标 CLI 版本，再自动切换当前绑定路径，避免升级成功但面板仍指向旧 npm 全局目录
- **多安装路径提示误导** — 安装管理与仪表盘会区分“当前绑定安装”和 PATH 残留；已绑定新版时，旧 npm 路径只提示为 PATH 残留，不再误导用户再次绑定旧版
- **Gateway 配对失败 / role-upgrade 循环** — 自动配对会补齐已有设备记录中的 `operator` role、scopes、approvedScopes 和 operator token，避免控制台反复提示 `pairing required: device is asking for a higher role`
- **配对修复误杀手动 Gateway** — 设备配对和聊天页自动配对不再主动 reload/restart Gateway，避免 Windows 上手动启动的 Gateway 被面板重启打断
- **Codex 导入缺少 API Key 后 OpenClaw 无法启动** — 导入 Codex/OpenAI 客户端配置时，如果引用的环境变量缺失，会阻止导入并提示补齐；保存 OpenClaw 配置时也会校验模型服务商的环境变量引用
- **仪表盘升级后仍显示旧版本/未知来源** — 升级或卸载完成后自动清理仪表盘版本缓存并刷新；自定义 npm prefix（如 `D:\...\npm-global\openclaw.cmd`）会读取 shim 内容识别为官方版或汉化版
- **升级弹窗关闭无效** — 修复升级完成后关闭按钮可能被页面刷新打断的问题

### 改进 (Improvements)

- **安装校验更严格** — npm 与 standalone 安装完成后都会校验目标版本，校验失败会保留旧绑定并给出明确错误
- **Gateway 重装提示更清晰** — 切换 OpenClaw 源后会先修复并绑定当前 CLI，再重装 Gateway 服务，失败时保留更明确的手动处理提示
- **Web/dev 后端行为对齐** — `scripts/dev-api.js` 同步桌面端的配对规范化、模型环境变量校验、安装绑定和 PATH 残留处理逻辑

### 测试与验证 (Testing)

- 已通过 `npm run build`
- 已通过 `node --check scripts\dev-api.js`
- 已通过 `cd src-tauri && cargo fmt --check`
- 已通过 `cd src-tauri && cargo check`
- 已通过 `cd src-tauri && cargo test commands::pairing::tests`
- 已通过 `npm run tauri build`（Windows NSIS / MSI 本地打包）

## [0.18.0] - 2026-06-06

### 新功能 (Features)

- **接入官方独立站 API** — 客户端版本发现、推荐安装包、下载链接、公告通知统一走 `https://claw.qt.cool`，由 Rust/Tauri 后端封装后提供给前端使用
- **完整安装包更新流程** — 启动检查和关于页改为推荐下载官方完整安装包，按 Windows / macOS / Linux 展示安装引导，不再把 Web 热更新作为用户主路径
- **官网公告与通知中心** — 新增左下角系统公告入口，支持通知与固定公告分流、关闭去重、中文/英文 fallback，以及官网 `surface=client` 公告接口
- **桌面端心跳统计** — Tauri 后台任务定时上报匿名稳定 client id、版本、平台、架构、语言等粗粒度信息，用于官网统计在线情况
- **登录页语言切换** — 首次登录和锁屏登录页支持直接切换语言

### 改进 (Improvements)

- **更新弹窗重设计** — 支持 Markdown 更新日志、安全渲染、长日志滚动、底部按钮固定、移动端适配和官网 / GitHub 下载入口
- **关于页更新入口收口** — 版本卡片只展示推荐安装包和 GitHub 备用下载，不再暴露热更新按钮
- **公告 UI 收紧** — 公告弹窗、底部工具按钮、默认密码提醒条都改为更轻量的客户端风格，减少遮挡
- **多引擎侧边栏适配** — 修复 Hermes / Xintian 主题对底部工具按钮的旧样式污染，通知、夜间模式、语言按钮统一为紧凑图标按钮
- **官网 URL 安全归一化** — 下载链接只允许官方站和 GitHub fallback，latest / announcements / legacy update 请求都附带 `_t` 缓存小尾巴
- **移除旧官网单页** — 删除仓库内 `docs/index.html`，官网由独立站维护；版本同步脚本不再处理旧官网 SEO 内容

### 修复 (Fixes)

- **Windows OpenClaw CLI 路径识别** — 补充 `openclaw.cmd` / `.exe` / `.bat` / `.js` 识别与规范化，避免把 npm 目录下不可直接执行的 `openclaw` shim 当作 Gateway 启动命令
- **更新日志显示不完整** — 更新弹窗内日志区域限制高度并独立滚动，避免内容截断或按钮被挤出视口
- **关于页更新信息挤压** — 修复推荐安装包文件名过长导致卡片文字竖排、布局破坏的问题
- **默认密码提醒过重** — 顶部提醒从大色块横幅改为轻量安全提示条，PC 和移动端都降低高度和视觉干扰
- **公告标签无法切换** — 修复通知为空时点击“通知”标签无反应的问题

### 兼容性 (Compatibility)

- `/update/latest.json` 继续只服务 `web-*.zip` 热更新包；新版用户升级主路径为完整安装包
- 完整安装包更新只打开浏览器下载，不做静默安装

### 测试与验证 (Testing)

- 已通过 `git diff --check`
- 已通过 `node --test tests\site-message-center.test.js`
- 已通过 `cd src-tauri && cargo fmt --check`
- 已通过 `cd src-tauri && cargo test site_api::tests`
- 已通过 `cd src-tauri && cargo check`
- 已通过 `cd src-tauri && cargo clippy --all-targets -- -D warnings`
- 已通过 `npm run build`

## [0.17.0] - 2026-05-28

### 新功能 (Features)

#### Hermes Agent 配置面板完整覆盖

以前 Hermes 的 `~/.hermes/config.yaml` 只有少数项能在面板里改，剩下都得手动编 YAML。这一版把 50+ 个配置项全部做成可视化表单，按主题聚合：

- **会话与运行时** — Session Runtime / Streaming / Memory / Compression / Tool Loop Guardrails / Channel Display / Quick Commands / Worktree Session / Prompt Caching / Logging / Cron Output / Memory Flush 等表单
- **模型管理** — Base Model / Model Aliases / Token Limits / Model Catalog / Auxiliary Model / Delegation Override / Provider Routing / Provider Timeout / OpenRouter Cache / Agent Quality
- **终端与沙箱** — Sandbox Image / SSH / Docker Env Forwarding / Docker Advanced / Cloud Runtime / Shell Environment / Env Passthrough / Execution Limits / Terminal Execution / Shell Hooks
- **看板（Kanban）** — Dispatch Config / Dispatcher / Concurrency / Worker Log / Profile Routing 五块运维参数全可视化
- **安全 / 隐私 / 审批** — Approval Safety / Checkpoint Rollback / Agent Runtime Guard / Tirith Security / Privacy Redaction / Input-Output Safety / Human Delay / Unauthorized DM Policy / Global Toolset Disable / Skills Security
- **Display / Skin / TUI** — TUI / Analytics / Skin / Defaults / Output / Run / Reliability / Tool Prefix 一整套显示策略
- **工具集 / 浏览器 / 语音** — Browser Advanced / Browser Camofox / Browser Tool / TTS Voice / STT / Web Tool Backend / X Search / LSP Diagnostic / Context Engine / Platform Toolsets / MCP Servers / Skills / Bundled Plugin Channels

每个面板都走 `<feature>_config_read` + `<feature>_config_save` 命令对，保留原 YAML 注释与未托管字段，写入前自动备份。

#### Hermes 维护与升级控制

- **Update Backup** — 升级前自动备份 `~/.hermes/config.yaml`，并展示备份历史可一键回滚
- **Session Store Maintenance** — 浏览会话存储统计、压缩与清理
- **Curator Maintenance** — 调度 curator 维护任务

#### Hermes 消息渠道矩阵扩充

新接入或恢复 **14 个渠道** 的可视化配置：

- iMessage、WhatsApp、Telegram（runtime options）、Discord（plugin runtime + guild 白名单 + app id）、Signal、Microsoft Teams
- LINE、Mattermost、Synology Chat、Google Chat、Zalo、DingTalk（钉钉）
- Tlon、IRC、Nostr、Twitch、Nextcloud Talk、ClickClack

同时新增**统一渠道配置编辑器**、`channel_config_read/save` 命令对、Gateway runtime 状态、多账户保存、SecretRef 保护、跨渠道通用 diagnostics。

### 改进 (Improvements)

- **Node.js 版本检测优先命中 nvm 管理版** — 修复用户装了 nvm 但 PATH 里还有系统 Node 时，被系统 Node 抢先识别的问题（[#295](https://github.com/qingchencloud/clawpanel/pull/295)）
- **agent models 与 merged openclaw.json 同步** — 写入 agent 配置后从合并后的配置读回 models，避免落盘与界面不一致（[#297](https://github.com/qingchencloud/clawpanel/pull/297)）
- **Dashboard 抑制过时加载** — 防止快速切换 Profile / 刷新时被取消的旧加载请求覆盖最新状态（[#301](https://github.com/qingchencloud/clawpanel/pull/301)）
- **Hermes Dashboard 触摸目标更大** — 移动端 / 触屏点击体验改进
- **Hermes Chat 健康横幅稳定化** — 不再因瞬时网络抖动反复闪烁
- **CI 触发条件扩展** — PR 从 `ready_for_review` 状态进入时也跑工作流

### 修复 (Fixes)

- **关键：上游 hermes-agent 0.14.0 漏装兼容兜底** — 上游 wheel 漏装了 `hermes_cli/dashboard_auth/` 子包（6 个文件）和 `hermes_cli/web_dist/` SPA 资源，导致 `hermes dashboard` 启动直接崩，进而让 ClawPanel 的 Profile / 多 Gateway 看板 / OAuth / Channels / Sessions 详情等所有依赖 9119 的页面集体报「请求被目标计算机拒绝」。本版在 `install_hermes` / `update_hermes` / `hermes_dashboard_start` 三处注入幂等的 pass-through stub，loopback 模式下安全；若上游补回真实文件，stub 自动让位
- **关键：Hermes 升级路径补齐 runtime extras** — `update_hermes` 与 `install_hermes` 现在统一附加 `--with croniter --with httpx --with openai --with aiohttp --with websockets`，避免升级后 Gateway 启动 platform 模块时报 `No module named ...`
- **关键：`hermes_venv_python` 感知 `uv tool install` 路径** — 早期只查 `HERMES_PYTHON` 与 `~/.hermes-venv`，但 ClawPanel 默认走 `uv tool install`，导致「可选依赖管理」「多 Gateway 看板」等页面对 99% 用户都误报「Hermes venv 未找到」。现在按优先级 `HERMES_PYTHON` → `~/.hermes-venv` → `<uv tool dir>/hermes-agent/{Scripts,bin}/python` fallback
- **群聊气泡显示 run_xxx 而非真实回复** — `hermes_agent_run` 返回的是 run_id 字符串而非结果对象，原代码把 run_id 当回复内容渲染。现在监听 `hermes-run-{started,delta,done,error,cancelled}` 事件，从 `payload.output` 取最终输出，按 run_id 过滤事件保证多 Profile 串行调度 race-safe
- **Hermes 原始配置保存校验** — 直接编辑 raw YAML 时校验 schema，避免写入非法配置导致 Gateway 启动失败
- **Hermes MCP Sampling 配置校验** — 防止非法 sampling 字段写入 config.yaml
- **渠道配置稳健性** — 多账户保存 / SecretRef 凭据保护 / Discord guild allowlist 暴露 / Discord application id 保留 / 默认账户选择稳定化 / 凭据字段校验 / OpenClaw 渠道策略归一化
- **Hermes 渠道密钥与运行时 env 对齐** — 避免面板存的 `${env:KEY}` 与 Gateway 进程实际读到的环境变量不一致
- **Web 端 OpenClaw 路径冲突扫描兼容** — Web 模式下 PATH CLI 冲突扫描接口对齐桌面端

### 测试与验证 (Testing)

- **回归** — `npm run build`、`cargo fmt --check`、`cargo check`、`cargo clippy --all-targets -- -D warnings` 全绿；Python 端在用户 uv-tool venv 实测 `from tools.lazy_deps import LAZY_DEPS` 返回 25 个 feature
- **关键路径手测** — 桌面端 Hermes 安装/升级、Gateway 启停、Profile / Channels / Dashboard / 可选依赖管理 / 群聊页面端到端通过

### 热更新兼容性 (Compatibility)

本版本 `src-tauri/src/lib.rs` 注册了 40+ 对新 Tauri 命令（各 `hermes_*_config_read/save`、渠道 / 维护命令），因此 `docs/update/latest.json` 的 `minAppVersion` 提升到 **0.17.0**：低于此版本的桌面端不会通过热更新拉到新前端，避免命令缺失导致页面崩溃。

## [0.16.5] - 2026-05-22

### 修复 (Fixes)

- **兼容已有 OpenClaw 安装** — Windows 桌面端自动发现范围扩展到 npm 全局目录、standalone 目录、常见 OpenClaw / Node 安装目录、`where openclaw` 结果，并支持 `openclaw.exe` / `openclaw.js` 入口，避免 Gateway 已运行但重启时报 “openclaw CLI 未安装”
- **已有安装导入引导** — Dashboard 启动 / 重启 Gateway 遇到 CLI 未绑定时，会打开已有 OpenClaw 安装绑定弹窗，不再只显示失败提示
- **Web 模式候选路径补齐** — Web 后端 CLI 发现同步补充 `openclaw.exe` 候选，保持桌面端与 Web 端行为一致

### 测试与验证 (Testing)

- **回归验证** — 已通过 `npm run build`、`node --test tests\*.test.js`、`cargo fmt --check`、`cargo check`、`cargo clippy --all-targets -- -D warnings`、`git diff --check`

## [0.16.4] - 2026-05-22

### 修复 (Fixes)

- **引擎选择页后端健康检查** — Web 模式启动时要求 `/__api/health` 返回 JSON 且 `ok: true`，避免静态站点 fallback 到 `index.html` 时被误判为后端在线，导致首次保存引擎选择失败
- **保存失败提示可诊断** — 引擎选择写入失败时显示结构化错误详情，不再只重复展示“保存引擎选择失败”
- **离线提示命令修正** — 后端离线引导中的生产启动命令改为项目实际支持的 `npm run serve`

### 测试与验证 (Testing)

- **回归验证** — 已通过 `npm run build`、`git diff --check`，并用 Playwright 验证引擎选择页正常保存与后端异常提示

## [0.16.3] - 2026-05-22

### 修复 (Fixes)

- **Windows Gateway 启动路径兼容** — 启动 Gateway 可见终端时不再手工给 `cmd /c start` 的窗口标题嵌套引号，降低 Windows `start` 在路径含空格 / `Gateway` 片段时误把 `Gateway\` 当作可执行文件的风险
- **绑定 CLI 路径更稳健** — 用户绑定到 OpenClaw 安装目录时，会解析到目录下的 `openclaw.cmd` / `openclaw.exe`，不再把目录本身写入 Gateway 启动脚本执行
- **内核升级弹窗多语言修复** — 新增运行时 `kernel` 模块语言包并注册聚合入口，修复升级弹窗、侧边栏内核升级提示、内核徽章等位置显示 `kernel.upgrade.title` / `kernel.upgrade.starting` 原始 key 的问题

### 测试与验证 (Testing)

- **回归验证** — 已通过 Rust fmt / check / clippy、模块化 i18n key 解析检查和 `npm run build`

## [0.16.2] - 2026-05-21

### 修复 (Fixes)

- **Dashboard 加载串行化** — 避免首屏加载、手动刷新与 Gateway 状态刷新并发执行时重复触发配置自愈写入，降低配置覆盖风险
- **默认模型自愈保留合法配置块** — Dashboard 修复无效主模型 / Fallback 链时，不再丢弃仍存在于 providers 中、但不在当前主备链上的 `agents.defaults.models` 条目
- **模型导入错误提示修复** — 导入 Codex / Claude Code / Gemini CLI 配置扫描失败时，显示结构化错误详情，不再出现 `[object Object]`
- **汉化内核推荐版本判断修复** — `isLatest` 对 `-zh.N` 后缀版本按推荐版本语义比较，避免 `2026.5.18-zh.1` / `-zh.2` 等小版本提示异常

### 测试与验证 (Testing)

- **回归验证** — 已通过 `node --test tests/*.test.js` 和 `npm run build`

## [0.16.1] - 2026-05-21

### 修复 (Fixes)

- **兼容 OpenClaw 最新 hello payload** — 支持从新版 `hello.server.version` 读取 Gateway 版本，同时保留旧版 `hello.serverVersion` 兼容，避免 2026.5.18+ 内核连接成功后 Dashboard 版本显示和特性门控为空
- **推荐 OpenClaw 内核更新** — 推荐目标更新到官方 `2026.5.19` 与汉化版 `2026.5.18-zh.1`

### 测试与验证 (Testing)

- **协议核对** — 已确认 OpenClaw `2026.5.18` / `2026.5.19` 仍为 Gateway WebSocket 协议 v4，无需实现 v5
- **回归验证** — 已通过 `node --test tests/kernel.test.js` 和 `npm run build`

## [0.16.0] - 2026-05-16

### 新功能 (Features)

- **Gateway 握手协议版本可见化** — 服务页与聊天调试页新增 `Proto v4` 徽标，显示当前 WebSocket 握手协议版本（v3 / v4），鼠标悬停说明这与设备签名 payload v3 schema 不是同一个版本号

### 改进 (Improvements)

- **晴辰助手识别 Hermes Agent 引擎** — 助手 system prompt 按当前活跃引擎分发，Hermes 模式下覆盖 Gateway 8642 / Dashboard 9119 双进程、Profile 多工作区、lazy_deps 按需依赖、`~/.hermes` 路径与 Top-5 排障清单，不再向用户混入 `openclaw` CLI 命令
- **Hermes Profile 管理自动拉起 Dashboard** — 进入 Profile 页自动 probe + 启动 9119 Dashboard，不再向用户暴露「连接被拒 (10061)」原始网络错误
- **隐藏桌面端无意义的 Docker 管理入口** — 服务页 Docker 多实例管理仅对 Web 部署模式有意义，桌面 Tauri 模式下不再渲染该面板，去除「未启用 / ENOENT」噪音；Web 模式保留全部功能
- **Fallback 模型链 Clear All 按钮** — 模型配置页支持一键清空整条 Fallback 链
- **页面 Header 横向排版** — Hermes Profile / 可选依赖 / 文件管理器 / 多 Gateway / 群聊 / 看板 / OAuth 等页面的标题与右侧按钮统一左右对齐，按钮不再挤在描述行下方
- **目录结构优化** — 调整代码组织，提升可维护性

### 修复 (Fixes)

- **Windows Gateway 终端窗口可见** — 改用 `cmd /c start` 创建独立控制台，绕开 Rust `Stdio::inherit` 让 `CREATE_NEW_CONSOLE` 失效的 Win32 行为；停止流程改用 netstat PID 跟踪，杀进程更精确
- **可选依赖管理保留 Rust 端原始安装提示** — 加载失败时显示「Hermes venv 未找到，请先安装 Hermes」等可操作提示，不再被 humanize-error 的通用模板「请确认目标资源是否仍存在」遮盖；同时修掉之前的 `[object Object]` 显示问题
- **Fallback 链不再被自动塞满** — `applyDefaultModel` 不再把所有非主模型自动写入 `fallbacks`，避免一次保存膨胀到 17+ 项导致候选池清空和 Add 按钮看似无反应；空 fallback 链是合法配置
- **CI 三平台恢复绿灯** — `commands/config.rs` 中 `push_client_candidate` / `scan_json_client_file` 加 `#[allow(clippy::too_many_arguments)]` 局部豁免，解除自 `e1eda2d` 起的 lint debt

### 测试与验证 (Testing)

- **发布前检查** — npm 前端构建、Rust fmt / check / clippy 三平台 CI 全绿（run 25955001087）
- **Playwright 回归** — 验证 Docker 管理桌面端隐藏 / Web 模式保留、lazy-deps 显示安装提示、Hermes 三页 header 横向布局、握手协议徽标渲染等核心改动

## [0.15.3] - 2026-05-13

### 修复 (Fixes)

- **退出/关机阶段不再启动外部清理进程** — 移除应用退出事件中启动 `taskkill.exe` 的兜底逻辑，避免 Windows 关机清理阶段新进程初始化失败导致 `0xc0000142` 弹窗

## [0.15.2] - 2026-05-13

### 修复 (Fixes)

- **退出时不再通过 cmd.exe 中转调用 taskkill** — 应用退出/系统关机时直接调用 `taskkill.exe` 关闭 Gateway 终端窗口，避免关机阶段 `cmd.exe` 初始化 DLL 失败导致系统事件日志报 `0xc0000142` 错误

## [0.15.1] - 2026-05-10

### 新功能 (Features)

- **首次引擎选择页** — 新增启动选择流程，支持选择 OpenClaw、Hermes Agent、双引擎或稍后配置，避免首次启动直接进入不匹配的安装向导
- **Hermes Agent Provider 预设增强** — 扩展 Provider 注册表与配置合并能力，前端、Web 后端和 Tauri 后端保持一致

### 改进 (Improvements)

- **Hermes Agent 流式对话兼容层** — 优先使用新的流式响应通道，失败时自动回退，并保持现有前端事件格式不变
- **Hermes Dashboard 生命周期管理** — 状态检测和停止操作优先使用 Hermes Agent 原生能力，失败后再回退到 ClawPanel 记录的进程信息，降低误报和误杀风险
- **Hermes Agent 安装体验** — 安装、升级和依赖补齐流程增加日志清理，避免用户界面暴露底层安装细节
- **多引擎初始化体验** — 引擎选择状态会持久化，切换引擎时清理旧请求缓存，减少跨引擎页面状态串扰
- **推荐内核版本策略** — 推荐版本更新到 `2026.5.7` 与 `2026.5.7-zh.1`

### 修复 (Fixes)

- **Hermes Dashboard 依赖提示** — 缺少 Web 依赖时改为引导使用内置安装按钮，减少手动命令操作
- **Hermes Agent 页面信息边界** — 清理 Dashboard、Setup、Chat、Skills、Memory、Logs、Cron、Extensions 等页面中的非必要实现细节展示
- **助手内置技能提示** — Hermes Agent 安装与升级建议改为使用 ClawPanel 内置向导，避免暴露底层安装命令

### 测试与验证 (Testing)

- **发布前检查** — 已通过 JS 语法检查、Rust 格式检查、Rust 编译检查和前端生产构建

## [0.15.0] - 2026-05-08

### 新功能 (Features)

- **内核版本兼容层** — 新增 `kernel.js` / `feature-catalog.js` / `api-compat.js`，统一管理 OpenClaw/Hermes 内核版本、特性门控、最低版本地板和新旧 RPC 返回结构兼容
- **内核升级提示** — 侧边栏新增可升级提示卡，低版本内核可直接触发一键升级流程；低于硬地板版本时显示阻断式引导，避免旧内核继续进入不兼容页面
- **CLI 冲突检测与隔离** — 新增 PATH 中外部 OpenClaw CLI 扫描、隔离、恢复能力，支持识别 Cherry Studio / Cursor / npm 全局安装等残留来源，降低错绑旧 CLI 的风险
- **Hermes 实时聊天桥接增强** — Web 模式补齐 Hermes Gateway `/v1/runs` 流式转发、API Key 注入、取消与错误事件处理，使浏览器模式与桌面模式聊天链路保持一致

### 改进 (Improvements)

- **OpenClaw 2026.5.6 适配** — 推荐版本更新到官方 `2026.5.6` 与汉化版 `2026.5.6-zh.1`，特性目录覆盖 sessions 分页、模型探测、memory deep status、doctor 修复、渠道进度等 5.x 能力
- **多版本内核兼容 UX** — Dashboard、服务页、Agents、Models、侧边栏和 WebSocket 连接流程统一接入内核快照，老内核自动降级，新内核显示更丰富状态
- **Gateway 重启体验** — 模型保存后先探测 Gateway 是否运行，运行中才防抖排队重启；未运行时只提示配置已保存，避免无意义 doctor/restart 卡顿
- **Hermes 安装依赖补齐** — `uv tool install` 统一追加 `croniter`，并默认安装 `hermes-agent[web]`，减少定时任务和 Web 面板运行时缺依赖
- **MiniMax 预设补全** — MiniMax 服务商预设恢复 OpenAI-compatible 入口，并补齐 M2.7/M2.5 及 highspeed 模型快捷项
- **热更新兼容底座** — 本次版本包含新增 Tauri 命令，热更新清单最低兼容版本提升到 `0.15.0`，避免旧桌面端加载不兼容前端

### 修复 (Fixes)

- **Hermes Gateway 本机自动拉起** — 自定义 Gateway URL 为 `127.0.0.1`、`localhost`、`::1` 等 loopback 地址时不再误判为远程 Gateway，桌面端和 Web 模式都会自动启动本机 Gateway
- **Hermes `/v1/runs` 连接失败诊断** — 启动 run 前自动确保本机 Gateway ready，请求失败时附带健康检查和日志尾部，便于定位 10061/连接拒绝等问题
- **Standalone 版本显示未知** — About 页和仪表盘优先读取 standalone 安装目录的 `VERSION` / `package.json`，正确识别官方版或汉化版，不再把一键安装包显示为未知版本或误判来源
- **仪表盘版本缓存自愈** — 检测到空版本、unknown 来源或不完整版本信息时自动清理 `get_version_info` 缓存并重新拉取，避免旧缓存长期显示未知
- **版本检测不再被运行态拖垮** — `openclaw status --json` 后移为 fallback 并增加短超时，避免 Gateway 未运行时拖慢 About 页和仪表盘
- **服务配置错误引导** — 启停服务遇到配置 schema 错误时弹出 `doctor --fix` 一键修复入口，而不是只显示技术错误 toast

### 测试与验证 (Testing)

- **本地 CI 链路补齐** — 新增/修复 kernel、Docker tasking、Gateway guardian policy、模型预设测试；本地通过 45 个 JS 测试和 16 个 Rust 单元测试
- **发布前检查增强** — Release 工作流文档增加人工确认门禁，要求版本号、提交、tag、push 前完成 Web/桌面/Hermes/OpenClaw 回归确认

## [0.14.0] - 2026-04-25

### 新功能 (Features)

- **心甜Claw 引擎入口** — 新增第三个引擎模式「心甜Claw」，提供产品介绍页、官网/下载入口、专属视觉样式与多语言文案，logo 图标资源同步更新
- **Hermes 服务商注册表** — 新增 22 个 Hermes Provider 注册信息（17 个 api_key、3 个 OAuth、1 个外部进程、1 个聚合占位），支持 API Key、OAuth、外部进程与聚合服务商，安装向导和仪表盘可动态加载服务商与模型配置
- **Hermes .env 高级编辑** — 新增非托管环境变量编辑页 `/h/env`，三个新 Tauri 命令（`hermes_env_read_unmanaged` / `hermes_env_set` / `hermes_env_delete`）严格拒绝触碰 ClawPanel 托管的 Provider 密钥，敏感值在 UI 中自动遮罩
- **Hermes 会话与用量分析增强** — 新增轻量会话摘要、按 Profile 浏览历史会话、Usage Analytics 后端统计与扩展主题页数据入口
- **Hermes Dashboard 自动拉起** — 仪表盘"打开 Hermes 面板"和扩展页相关链接点击时自动探活 9119 端口，未运行则后台 spawn 进程并轮询启动结果，附带依赖未装与 Windows 不兼容（POSIX-only 模块）的专属错误模态
- **Hermes Skills 工具集面板** — Skills 页顶部新增 Toolsets 区，解析 `hermes tools list` 输出，按平台显示 enabled/disabled 状态与刷新按钮，可视化 20 个内置工具集的启用情况
- **Hermes Agent 黑金特色区（官网）** — `docs/index.html` 新增 Hermes Agent 编辑风专题展示（4 张高清截图 h00-h03 + 4 个能力点矩阵），新增「Hermes Agent 图文指南」文档卡片与 `docs/hermes-agent.md` 视觉指南
- **Boot Manifest 启动页改版** — `index.html` 启动页升级为 IDE/Linear/Vercel 风格 manifest 列表，4 步骤错峰淡入动画，支持 zh/en 双语切换并通过 `clawpanel-lang-change` 与应用 i18n 同步
- **官网 Markdown 阅读器图片放大** — 文档读阅模态中的图片支持点击全屏 lightbox 浏览
- **Hermes Memory 概览卡** — Memory 页头部新增编辑风 overview 卡（kicker + 大标题 + 描述 + 4 块统计：记忆文件数 / 已填写 / 总词数 / 最近更新）

### 改进 (Improvements)

- **Hermes 仪表盘本地化** — 将 Gateway、Provider、连接目标、快捷操作、CLI 表头、保存/探测提示等硬编码文案接入语言包
- **Hermes 扩展与主题本地化** — 扩展页标题、说明、按钮、插件扫描与主题保存提示统一接入多语言文案
- **Hermes 记忆编辑体验** — 记忆文件编辑改为大尺寸模态框，避免长内容被卡片区域限制
- **日志下载反馈** — 桌面端日志下载保存到系统 `Downloads/ClawPanel` 并显示真实路径；Web 端继续浏览器下载并明确提示查看默认下载目录
- **侧边栏导航补全** — 补齐 Hermes 会话浏览、扩展与主题等导航项图标与文案
- **模型备选管理 UI** — 合并 PR #232，将主/备模型面板改为可折叠瀑布流编辑器，支持候选池分组、拖拽排序和备选提升为主模型
- **模型加载失败 UX 重做** — `src/pages/models.js` 配置加载失败不再是一行红字；改为带图标的错误卡 + 友好提示 + 可折叠技术详情（含 stack）+ 重试按钮，错误信息全 HTML 转义
- **`.page` 布局优化** — 水平 padding 改用 `clamp(--space-xl, 3vw, --space-3xl)`，宽屏不再贴边；新增 `.page-narrow` 类（`max-width: 960px`）供长文本/表单页保持可读性
- **Memory 单列断点提早** — 1100px 起切单列，避免 1024px viewport 下 copy 列被压到 230px、标题被迫 4 行
- **Web 模式跳过热更新检查** — Web 浏览器每次刷新自动拿最新前端，前端热更新无意义；跳过 `check_frontend_update` 调用，减少 dev console 404 噪音

### 修复 (Fixes)

- **Hermes Gateway 启动自修复** — 启动前自动检查并修复 `platforms.api_server.enabled`，避免升级或手动编辑配置后 Gateway 缺失 `/v1/runs` 能力，含 7 个 unit test 覆盖各种 YAML 形态；变更前自动写时间戳备份 `config.yaml.bak-<epoch>`，前端订阅 `hermes-config-patched` 事件并 toast 提示
- **Memory 页 Overview 穿模** — `.hermes-memory-page` 上一代旧设计遗留的 `display: flex; height: 100%` 把 5 个子项压在 899px viewport 里互相挤压，导致 overview 被压到 110px（自然 227px），标题溢出穿过半透明 stat 卡片；移除 flex 列约束，改回自然块级流，让外层 `#content` 滚动
- **Skills 页 hero/toolsets 被压缩** — 新加的 Toolsets 区与 hero 在 flex 列里争抢空间，hero 自然 240px 被压到 165px；hero + toolsets 锁 `flex-shrink: 0`，只让两栏 layout 区伸缩
- **Web 模式 Skills 页 ReferenceError** — `dev-api.js` 的 `hermes_skills_list` 调用了未定义的 `readHermesDisabledSkills`，导致 Web 模式打开 Skills 页直接报错；补上 `_readHermesDisabledSkills` helper，与 Rust 端 `read_disabled_skills` 同语义（缩进感知 YAML 解析）
- **Web/桌面下载行为分流** — `hermes_logs_download` 根据运行时区分桌面真实落盘与 Web Blob 下载，避免 Web 模式误保存到服务端目录
- **普通记忆文件下载提示** — Blob 下载提示改为说明浏览器默认下载目录，减少"下载没落点"的误解
- **`models.js` 多处 typo** — 修复 5 处 `star/start`、`abor/abort`、`textConten/textContent`、`resul/result` 错字（疑似上一次编辑被中断的残留）
- **死代码清理** — 删除 `src/style/pages.css` 中 56 行 `.hm-memory-*` 旧布局规则（编辑改版后已改用 `.hm-mem-*` 前缀，老类零引用）；CSS lint 顺手补 `line-clamp` 标准属性
- **Dependabot #11** — 升级 `rustls-webpki` 至 `0.103.13`，修复畸形 CRL BIT STRING 触发 panic 的拒绝服务风险
- **Dependabot #12** — 升级 `postcss` 至 `8.5.10`，修复 CSS stringify 输出中的 XSS 风险
- **rand 依赖更新** — 升级直接使用的 `rand` 至 `0.8.6`；Tauri 构建期传递依赖中的 `rand 0.7.3` 仍需等待上游解除

## [0.13.4] - 2026-04-20

### 改进 (Improvements)

- **模型列表 404 友好提示** — 部分服务商不提供 /models 列表接口（如 MiniMax 等），之前会显示 `HTTP 404 Not Found` 技术错误，现在改为弹窗提示「该服务商不支持自动获取，请手动填写模型 ID」，并提供一键进入手动添加流程
- **助手设置「获取列表」走后端** — 改为通过 Rust 后端代理请求，解决部分服务商不返回 CORS 头导致桌面端 WebView 报 `Failed to fetch` 的问题
- **HTTP 客户端支持 Brotli / Deflate** — reqwest 启用 brotli、deflate 解码，解决部分 API 返回压缩响应时 body 解析异常

### 修复 (Fixes)

- **测试按钮空响应** — 模型测试改用 stream: true + SSE 累积方式，绕开部分兼容网关 non-streaming 分支返回空 body 的已知 bug，行为与真实对话一致
- **测试诊断信息增强** — 后端返回完整响应头、字节数、前 200 字节 hex dump，前端展示完整模型回复与请求详情，方便用户自查上游问题
- **#236 Linux 全新系统部署失败** — 修复一键部署脚本中 npm 缓存被 root 拥有导致的 `EACCES` / `TAR_ENTRY_ERROR` 错误，新增缓存权限预检与自动修复，npm install 失败时自动清理 node_modules 后重试

## [0.13.3] - 2026-04-16

### 修复 (Fixes)

- **#212** 修复聊天界面 AI 消息内容在气泡中间区域空白的问题
- **#215** 修复 HTTPS 页面下 WebSocket 测试因写死 `ws://` 触发 Mixed Content 被拦截的问题
- **#219** 修复多实例共存时版本号检测错误：优先通过 `openclaw status --json` 读取运行中实例版本，并调整 CLI 路径查找优先级
- 修复引擎切换后仪表盘无限加载：给 `engine.boot()` 增加 10 秒超时，切换时清空 API in-flight 缓存
- 修复仪表盘请求超时：将整体 15 秒超时拆分为各请求独立超时，避免单个慢接口拖垮整个页面
- 修复热更新「假更新」循环（macOS/Linux）：`check_frontend_update` 优先读取已下载的 `.version` 文件，下载后写入版本号；CI release 构建前自动同步版本号

---

## [0.13.2] - 2026-04-13

### 新功能 (Features)

- **Hermes 日志查看器** — 新增 Agent 日志页面，支持文件列表、级别过滤、关键词搜索，左右分栏布局实时浏览日志
- **Hermes Skills 浏览器** — 新增 Skills 页面，左侧分类列表 + 右侧 Markdown 详情预览
- **Hermes 记忆编辑器** — 新增记忆文件页面，支持查看和编辑 Agent 笔记（MEMORY.md）与用户画像（USER.md）
- **Hermes 定时任务可视化** — 定时任务页面全新重写：统计卡片、快捷预设按钮（每5分钟/每小时/每天9:00等）、cron 表达式实时人性化预览、SVG 图标操作按钮

### 改进 (Improvements)

- **仪表盘模型配置折叠** — 模型配置区域默认折叠，点击可展开/收起，节省仪表盘空间
- **定时任务执行反馈** — "立即执行"按钮点击后显示✓/✕状态闪烁，明确告知执行结果
- **Hermes CLI 命令完整对接** — Rust 后端新增 sessions/logs/skills/memory 全套 CLI 命令，Web 后端同步实现
- **API 代理认证注入** — `hermes_api_proxy` 自动从 .env 注入 API_SERVER_KEY，解决 Cron 等页面 "Invalid API key" 错误

### 修复 (Fixes)

- **定时任务显示 [object Object]** — 正确解析 Gateway 返回的 schedule 对象（`{kind,expr,display}`），提取 cron 表达式显示
- **定时任务保存 'str' has no attribute 'get'** — 保存时发送 `{kind:'cron', expr:...}` 对象格式，匹配 Gateway 期望的结构
- **ClawPanel 误杀外部 Gateway** — `cleanup_zombie_gateway_processes` 不再杀死外部启动的健康 Gateway 进程，改为采纳其 PID
- **croniter 依赖缺失** — `uv tool install` 添加 `--with croniter`，确保定时任务功能开箱即用
- **API 代理错误提取** — 修复嵌套错误对象（`{error:{message:...}}`）的提取逻辑

---

## [0.13.1] - 2026-04-13

### 新功能 (Features)

- **Hermes 安装本地/自定义模式** — 安装步骤新增「本地」和「自定义」双模式切换：本地模式一键安装核心包；自定义模式可输入已有 Gateway URL 直接连接，适合已手动安装或远程部署的用户
- **Hermes 管理模态框** — 关于页面 Hermes 卡片的配置/升级/卸载操作改为模态框交互，升级和卸载过程支持实时日志 + 进度条显示

### 改进 (Improvements)

- **安装流程精简** — Hermes 安装移除可选组件（extras）选择 UI，只安装核心包，最大化安装成功率；扩展组件可在安装后按需添加
- **安装实时反馈** — 安装过程内嵌实时日志面板 + 进度条 + 百分比显示，用户可直观感知进度
- **引擎切换骨架屏** — 切换引擎模式和初始启动时显示骨架屏动画，消除内容区空白等待期
- **仪表盘加载动画** — Hermes 仪表盘在数据加载期间显示骨架屏，替代之前的空白页面

### 修复 (Fixes)

- **安装 "Executable already exists" 错误** — `uv tool install` 添加 `--force` 标志，解决重复安装时可执行文件已存在的报错
- **安装失败错误处理** — 安装失败时显示醒目的红色错误提示框（含详细错误信息），保留日志面板供排查，进度条变红，按钮变为「重试」
- **引擎切换后侧边栏不更新** — 切换引擎后调用 `engine.boot()` 检测实际状态，并通过 `onEngineChange` 重绑状态监听，确保侧边栏菜单正确反映新引擎的就绪状态
- **Setup 步骤指示器可点击** — 已完成的步骤可点击返回查看，不再自动跳转仪表盘
- **面板更新检测（Web 模式）** — `check_panel_update` 实现 GitHub/Gitee API 查询，Web 模式可正常检测新版本
- **废弃翻译键清理** — 移除 14 个不再使用的热更新相关 i18n 键

---

## [0.13.0] - 2026-04-13

### 新功能 (Features)

- **Hermes Agent 多引擎支持** — 新增 Hermes Agent 引擎，与 OpenClaw 双引擎并行，自由切换、各自独立管理。包含完整的 Hermes 仪表盘、服务管理、模型配置、Agent 管理等页面
- **Hermes Agent 对话** — 内置 Hermes Agent 聊天界面，支持工具调用可视化、SSE 流式输出、多会话管理、Slash 命令
- **文件系统访问开关** — Hermes Agent 对话新增文件访问开关，开启后 Agent 可读取本机文件，自动适配 Windows/macOS/Linux 命令
- **多安装清理工具** — OpenClaw 多安装检测与一键清理，支持查看所有安装路径、卸载命令、CLI 绑定

### 改进 (Improvements)

- **官网与文档全面更新** — 官网 index.html、所有 11 语言 README 更新为多引擎架构描述，SEO meta/OG/Twitter Card/Schema.org 同步更新
- **内部文档整理** — 规划与开发文档从 docs/ 迁移至 .tmp/，不再对外暴露

### 修复 (Fixes)

- **Gateway 冲突引导优化** — 外来 Gateway 冲突弹窗新增一键清理按钮，直接跳转安装管理

---

## [0.12.0] - 2026-04-11

### 新功能 (Features)

- **OpenClaw 4.9 全面适配** — 完成上游 OpenClaw `2026.4.9` 全量兼容性审查（180+ 文件 diff），涵盖 Gateway RPC、Agent 配置 schema、渠道插件基础设施、Setup wizard、所有消息渠道（LINE/Matrix/Slack/Teams/Telegram 等），确认完全兼容

### 改进 (Improvements)

- **推荐内核统一升级** — `openclaw-version-policy.json` 全版本（0.9.0 ~ 0.12.0）推荐内核统一升级至 `2026.4.9`（官方版）/ `2026.4.9-zh.2`（汉化版），不再保留旧版 3.13 / 3.28 映射
- **安装流程稳健性提升** — 旧版本清理（npm uninstall）增加 30 秒超时保护，清理失败不阻断安装成功报告；Windows 进程检测从废弃的 wmic 迁移到 PowerShell Get-Process / Get-CimInstance，兼容 Windows 11
- **Standalone 安装包适配** — 兼容 CI 新版 edition 格式 `latest.json`（`editions.zh.version`），修正文件名前缀（`openclaw-zh-`）和 R2 下载路径（`/zh/{version}/`），同时保持旧 flat 格式向后兼容

## [0.11.6] - 2026-04-07

### 新功能 (Features)

- **Skills 多 Agent 支持** — Skills 页面新增 Agent 选择器，不同 Agent 可独立管理各自的 Skills 目录；后端 Rust/Node.js 双端均支持 agent_id 参数路由
- **助手工具模式流式输出** — 晴辰助手工具调用模式从非流式改为流式，AI 文字逐 token 打字机显示，tool_calls 分块累积后再执行

### 改进 (Improvements)

- **OpenClaw 4.5 兼容** — 实时聊天页面支持全部 Agent 事件流（lifecycle / item / plan / approval / thinking / command_output），新增 3 分钟终极超时和实时计时器，解决无回复时 UI 永远卡住的问题
- **热更新替换为稳定版下载** — 关于页和全局更新横幅不再展示热更新/重载，改为引导用户前往官网或 GitHub 下载最新稳定版

### 修复 (Fixes)

- **Gateway 状态抖动** — 仪表盘刷新增加 5 秒节流和并发保护；TCP 端口检测增加重试（1s+2s）；Gateway 停止判定从 2 次提高到 3 次连续检测；自动重启前增加 3 秒延迟确认
- **助手空灰色气泡** — 修复流式响应 0 内容块时静默成功导致空消息持久化的 bug；新增流内错误事件捕获、渲染时过滤空消息、finally 块清理机制

## [0.11.5] - 2026-04-07

### 新功能 (Features)

- **SkillHub 技能商店（SDK 化）** — Skills 页面新增"搜索安装"商店 tab，支持浏览全量索引、客户端实时过滤、一键安装；底层从 CLI 调用全面迁移到内置 HTTP SDK（Rust + Node.js 双端），不再依赖 OpenClaw CLI 即可搜索和安装社区 Skill

### 改进 (Improvements)

- **Skills 命令层精简** — 移除 6 个旧 CLI 依赖命令，新增 3 个 SkillHub SDK 命令（search / index / install），本地扫描命令改为纯文件系统操作
- **AI 助手工具迁移** — 晴辰助手的 Skill 搜索/安装工具从 ClawHub CLI 调用迁移到 SkillHub SDK，工具定义、系统提示、handler、显示标签全部更新
- **前端 CSS 清理** — 移除 13 条不再使用的旧 Skills 页面样式（hero 展示区、tips 区域）

### 修复 (Fixes)

- **技能索引加载失败** — 修复 SkillHub 索引 API 返回 `{total, skills}` 包装对象导致 JSON 解码失败的问题（Rust 端新增 `IndexResponse` 包装结构体，Node.js 端提取 `.skills` 字段）
- **技能名称显示** — 修复商店列表因 API 字段名不匹配（`name` vs `display_name`）导致只显示 slug 的问题

## [0.11.4] - 2026-04-06

### 新功能 (Features)

- **聊天气泡一键复制** — 实时聊天和晴辰助手的消息气泡新增复制按钮，悬停显示，点击后有 ✓ 反馈
- **Git 路径扫描** — 设置页 Git 路径配置新增"扫描"按钮，自动检测常见安装位置（Program Files、Scoop、Chocolatey、GitHub Desktop、VS Code、MSYS2、Homebrew、Xcode CLT 等），可一键选用

### 修复 (Fixes)

- **IME 输入法回车误发** — 中日韩输入法组合输入时，按回车确认候选词不再误发消息（assistant.js 补充 `isComposing` + `keyCode 229` 检测）
- **Gateway 外部实例误报** — 外部启动的 Gateway（systemd / Docker / 手动）现在会自动认领，不再误判为"外部实例"弹出引导弹窗；`ensure_owned_gateway_or_err` 和 `get_services_status` 均增加端口 + 数据目录匹配时的自动认领逻辑
- **Gateway 状态不一致** — 服务页外部 Gateway 显示黄色警告点而非绿色；顶栏区分外部 Gateway（警告 + 认领）与已停止（信息 + 启动）；操作后立即同步全局状态
- **模型 fallback 自动填充** — 模型保存时不再自动填充 fallback 预设 (fixes #190)
- **自定义 Git 路径** — 支持用户自定义 Git 可执行文件路径，Skills 打包路径增强

### 安全 (Security)

- **依赖补丁** — picomatch 4.0.4、rustls-webpki 0.103.10 安全更新

## [0.11.3] - 2026-04-03

### 修复 (Fixes)

- **推荐稳定版映射** — `0.11.1` / `0.11.2` 现在会正确继承并显示 OpenClaw `2026.3.28` / `2026.3.28-zh.2`，不再错误回退到旧的 `2026.3.13` 默认值；桌面端 Rust 后端和 Web 模式 `dev-api` 统一采用同一套 panel patch 版本兜底匹配逻辑
- **多安装提示误报** — 仪表盘检测到多个 OpenClaw 安装时，若用户已经显式绑定 CLI，则不再继续显示橙色告警和“去配置”按钮，避免误导已经完成绑定的用户
- **托管 Agent 地址校验** — 托管 Agent 现在会规范化并校验第三方模型地址，自动清理 `/chat/completions`、`/models`、`/api` 等尾部路径，兼容 OpenAI / Anthropic / Gemini / Ollama，并拦截无效的 `tauri.localhost` 或非 `http(s)` 地址

### 改进 (Improvements)

- **多安装引导弹窗重构** — “检测到多个 OpenClaw 安装”对话框改为更适合新手理解的卡片式布局，新增“为什么会看到这个提示”、当前绑定/自动检测信息卡、步骤化建议和高亮的安装列表
- **Tauri 运行时检测统一** — 抽出 `isTauriRuntime()` 统一判断桌面端环境，减少 `window.__TAURI_INTERNALS__` 直判带来的分支分散问题，改善主入口、聊天页和调试页的 WebSocket/桌面环境兼容性

## [0.11.2] - 2026-04-02

### 修复 (Fixes)

- **Gateway 归属误判** — 放宽 Gateway owner 判定，改为按端口 / CLI 路径 / OpenClaw 目录签名识别当前绑定实例，不再因 PID 漂移把当前面板已启动且可正常聊天的 Gateway 误判为“外部实例”；检测到 PID 变化时会自动回写 `gateway-owner.json`，修复服务页误报、Dashboard 外部实例提示以及顶部“Gateway 未运行”误报 (fixes #176)

## [0.11.1] - 2026-04-02

### 改进 (Improvements)

- **Windows 双版本安装包** — 新增 Windows 完整包（含 WebView2 离线安装器，~200 MB），适合内网/断网环境；默认安装包恢复为轻量版（~10 MB），Win10 1803+ / Win11 已预装 WebView2 无需额外下载

## [0.11.0] - 2026-04-02

### 新功能 (Features)

- **聊天文件面板** — 实时聊天页面新增工作区文件面板，可浏览和管理 Agent 工作区文件
- **渠道引导优化** — 改进渠道配置和初始设置引导流程，降低上手门槛
- **配置校准修复** — 服务页面新增「继承修复」和「重置修复」两种配置校准模式，可一键修复 openclaw.json 配置异常
- **MiniMax 模型预设** — 新增 MiniMax M2.7 / M2.5 系列模型预设，更新 API 地址到 api.minimax.io (#163)
- **OpenClaw 3.28 策略映射** — 新增 `0.11.0` → 官方版 `2026.3.28` / 汉化版 `2026.3.28-zh.2` 的推荐稳定版映射

### 修复 (Fixes)

- **Linux 安装权限** — 重构 Linux npm 全局安装提权机制：`sudo -E` 替换为 `pkexec` 图形密码对话框，降级到 `sudo --non-interactive`；自动检测 nvm/fnm/volta 用户目录跳过提权 (fixes #175)
- **Gateway 死循环** — `_autoPairAndReconnect` 配对成功后不再调用 `reconnect()` 重置计数器，防止 origin not allowed 修复触发无限循环阻塞服务器 (fixes #160)
- **readConfig 未定义** — Web 模式替换为内联 `fs.readFileSync/writeFileSync` (fixes #165)
- **systemd PATH 缺失** — `findOpenclawBin` 添加 npm 全局路径，systemd 服务注入 PATH 环境变量 (fixes #156)
- **Docker 双容器冲突** — 新增 `DISABLE_GATEWAY_SPAWN` 环境变量，禁止 ClawPanel 容器启动本地 Gateway (fixes #159)
- **Gateway 检测冲突** — `linuxCheckGateway` 验证进程名，拒绝操作非 OpenClaw 进程 (fixes #151)
- **版本源检测重构** — standalone 目录集中化、Windows .cmd shim 解析、Linux 检测补全，修复跨源切换后显示旧源的问题 (#161)
- **汉化版检测兜底** — 版本号含 `-zh` 时强制判定为汉化版，不再依赖文件系统路径检测
- **Gateway 状态误报** — 避免 PID 查找失败时错误报告 Gateway 已停止
- **配置 profiles 污染** — 自动清理 `auth.profiles` / `agents.profiles` 等被误注入的字段
- **仪表盘运行态误导** — Dashboard 仅在 Gateway 运行时才请求状态摘要，停止时清空旧缓存
- **确认弹窗溢出** — 修复内容过长时确认对话框溢出的样式问题
- **版本同步脚本** — `npm run version:set` 现在会一并同步 `package-lock.json`

### 改进 (Improvements)

- **Gateway 兼容性** — 改进 Gateway 协议兼容性和完善 i18n 清理
- **维护文档** — 更新版本维护和 OpenClaw 3.28 兼容性文档
- **README** — 新增升级/卸载教程，更新致谢列表（octo-patch, SEVENTEEN-TAN, roc-xie 等贡献者）

## [0.10.0] - 2026-03-26

### 新功能 (Features)

- **开机自启** — 面板设置新增开机自启开关，基于 tauri-plugin-autostart（仅桌面版）
- **Gateway 一键修复** — 启动失败时顶部 banner 显示「一键修复」按钮，弹窗执行 `openclaw doctor --fix` 并显示实时日志，修复完成自动重启 Gateway
- **渠道插件版本智能适配** — 安装渠道插件时自动匹配用户 OpenClaw 版本（@openclaw/ 前缀包 pin 版本号，微信/QQ 独立版本号不 pin）
- **微信插件兼容检测** — 检测已安装微信插件与 OpenClaw 版本的兼容性，不兼容时显示红色警告 + 升级引导 + 手动安装命令
- **微信扫码二维码渲染** — 安装/登录流程中自动检测微信 QR URL 并渲染为可扫描的二维码图片
- **赞助项目区域** — 关于页面新增赞助区域（BNB QR 码 + 点击预览大图，仅非中文语言显示）
- **联系邮箱** — 关于页面商务合作改为 support@qctx.net 可点击邮箱链接

### 修复 (Fixes)

- **仪表盘版本缓存** — 切页后版本信息不再丢失，新增持久化缓存 + 实例切换自动清空 (fixes #145)
- **macOS 手动安装检测** — 兼容 standalone (~/.openclaw-bin)、/opt/openclaw、Homebrew ARM/Intel 路径，无 plist 时返回默认 Gateway 条目 (fixes #144)
- **更新提示持久化** — 全局更新 banner 从 sessionStorage 改为 localStorage，关闭后不再每次重启都弹 (fixes #146)
- **AI 助手 Web 模式** — Web 部署模式下 AI 测试走后端代理绕过 CORS (fixes #148)
- **子 Agent 模型配置** — 不再在切换默认模型时强制覆盖所有子 Agent 的 model.primary (fixes #142)
- **nvm 版本排序** — nvm/fnm 版本目录按倒序排列，最新版 Node.js 优先检测 (fixes #143)
- **热更新 banner** — 热更新下载后记录已应用版本到 localStorage，重载后不再重复提示
- **版本号解析** — 修复 `openclaw --version` 输出解析，正确取版本号而非 commit hash（影响版本显示、升级检测、插件兼容判断）
- **插件 minHostVersion 检测** — 插件安装失败时检测宿主版本不满足，给出明确升级提示
- **微信插件清理** — 重装前自动删除旧插件目录 + 清理 openclaw.json 残留配置

### 改进 (Improvements)

- **插件安装体验** — 网络慢时显示「正在下载，请稍候」提示，避免空白等待
- **i18n 国际化** — 新增 Guardian 修复弹窗 15 个 key + 渠道兼容 2 个 key + 赞助 2 个 key（11 种语言）
- **10 个非中文 README** — 新增 Sponsor + Contact 区域（BNB QR + support@qctx.net）

## [0.9.9] - 2026-03-24

### 新功能 (Features)

- **完整 i18n 国际化** — 全部页面使用 t() 国际化，侧边栏语言切换器（可搜索上拉下拉框），支持 11 种语言
- **多语言 README** — 新增日本語、한국어、繁體中文、Tiếng Việt、Español、Português、Русский、Français、Deutsch 共 9 个 README 文件
- **模型配置 Ollama 原生支持** — API 类型新增 `ollama` 选项，自动跳过 /v1 追加，助手页面显示 Ollama 专属提示

### 修复 (Fixes)

- **Cron 投递参数格式** — delivery mode 从错误的 `push` 修正为 `announce`，移除无效的 `to` 字段 (fixes #141)
- **Cron 单渠道用户** — 允许单渠道用户选择投递渠道（之前 ≤1 个渠道会隐藏选择器）
- **Cron 编辑保留投递** — 任务编辑时正确保留 delivery 字段
- **Ollama 配置覆盖** — ClawPanel 不再将用户手动配置的 `api: "ollama"` 覆盖为 `openai-completions` (fixes #140)
- **版本检测错误** — Windows 下优先通过 CLI 路径判断安装来源，默认返回 `official` 而非 `chinese` (fixes #139)
- **版本号读取** — npm 全局目录按活跃 CLI 来源决定检查顺序，避免读到非活跃包的旧版本号
- **助手 API 类型一致性** — `normalizeApiType` 统一 `google-generative-ai` 键名，修复 `requiresApiKey` 判断

### 改进 (Improvements)

- **官网品牌更新** — 公益 AI 接口 → 晴辰云 AI 接口，新增合规声明
- **官网 SEO 优化** — meta 标签新增晴辰云、晴辰助手、Discord、多语言等关键词
- **官网 Footer** — 新增 11 语言 README 链接行
- **元宝派链接更新** — 全站更新为新链接
- **移除独立安装包推广** — 下载区移除过时的 OpenClaw 独立安装包推广块

## [0.9.8] - 2026-03-23

### 新功能 (Features)

- **渠道管理全面增强** — 新增渠道列表 + Agent 绑定双面板布局，支持渠道卡片批量管理
- **10 大消息渠道全覆盖** — QQBot、Telegram、Discord、Slack、飞书、钉钉、微信、Signal、Matrix、MS Teams 全部支持面板内配置、保存、校验
- **Signal 在线校验** — 新增 signal-cli HTTP daemon 连通性检测（/v1/about 端点），返回 API 版本信息
- **MS Teams 在线校验** — 新增 Azure AD OAuth2 client_credentials 流程校验 App ID / App Password / Tenant ID
- **微信 ClawBot 集成** — 腾讯微信官方 `@tencent-weixin/openclaw-weixin` 插件一键安装 + 扫码登录，QR 码 Canvas 渲染（手机可扫描）、插件版本检测与升级提示、登录后自动写入渠道配置并刷新列表
- **QQ 渠道诊断** — QQBot 渠道增加专属诊断工具，检测插件安装、配置状态
- **Agent 绑定 CRUD** — 支持在面板内直接创建/编辑/删除 Agent 路由绑定
- **渠道标签映射** — 新增 channel-labels.js，统一中文渠道名称（如 telegram→Telegram, discord→Discord）
- **Docker 部署支持** — 新增 Dockerfile 多阶段构建 + docker-compose.yml + 一键部署脚本
- **Skills 管理增强** — Skill 验证、扫描、安装功能全面增强，支持 fullPath 检测
- **Messaging 插件迁移** — QQBot 插件自动迁移到 @tencent-connect/openclaw-qqbot

### 修复 (Fixes)

- **WhatsApp 渠道移除** — 上游 WhatsApp 插件运行时未加载（Gateway `web.login.start` 返回 `not available`），暂时移除；改用微信官方渠道替代
- **messaging.rs 编译错误修复** — 修复 `insert_array_as_csv` 缺少引用、Matrix/MS Teams 保存时 `cfg` 双重可变借用导致编译失败
- **Gateway PID 检测逻辑修复** — Windows `is_process_alive` 从错误的前缀匹配改为精确 PID 字段解析
- **JSON 配置修复重写** — `fix_common_json_errors` 单引号修复和注释剥离完全重写，避免截断 URL 中的 `//`
- **Linux 异步阻塞修复** — `check_service_status` 和 `start_service_impl` 中的同步 TCP 连接改用 `spawn_blocking`
- **XSS 安全修复** — channels.js `showWarning`、main.js `errMsg`、agents.js `renderBindingBadges` 和错误加载均添加 HTML 转义
- **渠道卡片编辑按钮修复** — 已接入渠道卡片的「编辑」按钮缺失 click handler，点击无响应；现已补全事件绑定
- **微信渠道检测修复** — 微信登录后自动写入 `channels.openclaw-weixin` 配置，修复 `platform_list_id` / `platform_storage_key` 双向映射，登录后立即刷新列表
- **Vite 代理修复** — 移除重复 `ws: true`、无效 `econnreset` 事件监听，修复 WebSocket socket 错误处理
- **Docker 部署修复** — .dockerignore 不再排除 src/，volume 挂载路径与 Dockerfile USER 一致
- **心跳检测修复** — WebSocket 首次连接时 `_lastMessageAt` 初始化为 `Date.now()`，避免心跳永远不触发
- **PID 安全假设修复** — `get_gateway_pid_by_port` 读不到命令行时不再假定为 Gateway

### 改进 (Improvements)

- **Win11 wmic 兼容** — `read_process_command_line` 优先使用 PowerShell `Get-CimInstance`，fallback 到 wmic
- **macOS Intel 路径兼容** — 版本检测和来源检测同时查找 `/opt/homebrew`（ARM）和 `/usr/local`（Intel）
- **macOS PID 检测** — 服务状态检测新增 `lsof` 获取 PID，不再始终返回 None
- **Windows 路径兼容** — Skills fullPath 验证支持 Windows 盘符路径（如 `C:\`）
- **gateway_listen_port 缓存** — 新增 5 秒缓存，避免服务检测时频繁读文件解析 JSON
- **第三方 API 接入引导优化** — 移除内置密钥，改为引导式流程（注册→填密钥→选模型），新增助手↔OpenClaw 双向同步按钮（带确认框）
- **API 错误信息完整展示** — 模型测试和助手测试的 API 错误（如 429 限流）完整显示 error.message，URL 自动转为可点击链接，方便排查和引流
- **飞书渠道升级** — 从 `@openclaw/feishu` 迁移到飞书官方插件 `@larksuite/openclaw-lark`，支持文档读写、多维表格、日程等高级能力，一键扫码创建机器人；保存新插件配置时自动禁用旧 feishu 插件防止冲突
- **日间/夜间模式圆形扩散动画** — 主题切换时新主题从指定角落以圆形向外扩散覆盖整个页面（View Transitions API），白切黑从左下角、黑切白从右上角，不支持的浏览器自动降级
- **Gateway 重启防卡死** — `gateway_command` 增加 20s 超时，超时后自动 force-kill 残留进程并 fresh start；全平台启动前端口占用检查防止重复拉起；Guardian 自动守护在 Tauri 桌面端也启用；状态轮询间隔从 30s 缩短至 15s
- **Regex 编译优化** — 多行注释正则改用 LazyLock 静态编译
- **Agent 配置注释修正** — `agents.profiles` 注释修正为上游实际的 `agents.list`
- **Linux cmd 候选清理** — 移除 Unix 平台上无意义的 `openclaw.cmd` 候选路径
- **微信渠道升级体验** — 升级操作不再弹出扫码二维码，按钮文案区分安装/升级
- **版本更新检测** — CI 不再将 minAppVersion 写死为当前版本，修正 latest.json 生成逻辑
- **全平台 Clippy 修复** — 修复 Linux/macOS/Windows 上的 Rust Clippy 警告（strip_prefix、dead_code、unnecessary_unwrap 等）
- **Linux Gateway 守护** — Linux 平台补齐 Duration 导入和 cleanup_zombie_gateway_processes 实现（通过 fuser 查端口占用进程并 kill）

### 待规划 (Planned)

> 以下为已归档的规划方案摘要，原独立文档已清理。

- **Gateway 运行检测重构** — 用统一的「端口 + HTTP 探针」方案替换当前各平台复杂的进程/netstat/launchctl 检测逻辑，跨 Windows/macOS/Linux 统一实现。核心思路：先查端口占用确认进程存在，再发 HTTP 请求确认是 Gateway（`GET /v1/health` 或 `/v1/version`）。详见原 `docs/gateway-detection-plan.md`
- **AI 助手功能扩展** — 五大模块：① Docker/WSL 管理（容器操作、镜像管理）② Web 搜索（搜索引擎集成、结果注入上下文）③ SSH 远程管理（连接/命令/文件传输）④ 知识库/灵魂迁移（导入导出 Agent 灵魂与知识）⑤ 模型配置自动导入（从服务商 API 自动发现模型）。详见原 `docs/assistant-features-plan.md`
- **Docker 多实例管理** — API 代理 + 实例切换架构，支持一台机器部署多个 OpenClaw Docker 实例并在面板内统一调度。涉及 dev-api.js 代理层、前端实例选择器、数据隔离。详见原 `docs/docker-multi-instance-plan.md`
- **国际化 (i18n)** — 基于 i18n.js 核心模块实现中英双语，语言包 JSON 结构，按页面逐步迁移硬编码中文字符串。包含语言检测、降级策略、参数插值。详见原 `docs/i18n-plan.md`
- **命令执行权限管理** — AI 助手执行终端命令时支持白名单/黑名单规则，四种模式（确认/白名单/黑名单/无限），glob 通配符匹配，存储于 `clawpanel.json`。详见原 `docs/ROADMAP-v0.9.md`
- **安装体验优化** — 默认安装原版包、保存自定义 Node.js 路径后实时生效验证、Linux Web 版后台一键更新机制
- **其他** — 渠道级消息统计、更多国内模型服务商预设、Rust 原生 Docker API（bollard）、前端热更新增量包

## [0.9.7] - 2026-03-21

### 新功能 (Features)

- **Markdown 表格渲染** — 聊天消息中的 Markdown 表格以 HTML 表格形式展示，支持表头高亮、斑马纹、悬停效果 (#112)
- **Doctor 一键诊断修复** — 新增 `openclaw doctor --fix` 和 `openclaw doctor` 后端命令，支持从面板内自动检测和修复配置问题 (#103)
- **自定义 OpenClaw 安装路径** — 初始设置和服务管理页支持自定义 OpenClaw 配置目录（如 `E:\数据\AI\.openclaw`），解决非默认安装位置的检测问题
- **关闭窗口最小化到托盘** — 关闭主窗口时最小化到系统托盘，不退出应用
- **应用重启命令** — 设置变更后支持从面板内一键重启应用

### 修复 (Fixes)

- **Agent 创建失败兜底** — CLI 创建 Agent 超时或失败时，自动降级为直接写 openclaw.json，不再因 CLI 卡死导致创建失败
- **模型 API 类型自动修复** — 保存时自动将错误的 API 类型（如 `google-gemini` → `google-generative-ai`）修正为上游支持的格式 (#97)
- **SkillHub 安装状态竞态** — 搜索时先实时检测 SkillHub 安装状态，避免缓存误判导致误报"请先安装"
- **聊天响应看门狗** — 发送消息后 15 秒无 delta 事件自动刷新历史，防止响应丢失时 UI 卡在等待状态
- **Clippy 编译警告** — 修复 dead_code 和 manual_flatten 编译警告，代码更规范

### 改进 (Improvements)

- **模型配置可折叠** — 每个服务商区块支持折叠/展开，模型多时页面更清爽 (#98)
- **PATH 检测优先级优化** — macOS/Linux/Windows 均调整为版本管理器路径（nvm/volta/fnm）优先于系统路径，减少环境检测误判
- **聊天 typing 提示增强** — 等待回复时支持显示工具调用等状态提示文字
- **官网内容更新** — 新增 apple-touch-icon、布局优化、图标资源重命名解决浏览器缓存问题
- **贡献者致谢** — README 和 CONTRIBUTING.md 新增历史贡献者致谢名单及维护指南

## [0.9.6] - 2026-03-18

### 修复 (Fixes)

- **仪表盘二次加载崩溃** — 切换页面后返回仪表盘不再报 `Cannot read properties of null (reading 'recommended')` (#100)
- **聊天代码单引号乱码** — 代码块中 `'` 不再显示为 `&#x27;`，修正 Markdown 渲染器的 HTML 转义策略 (#99)
- **聊天图片路径反斜杠丢失** — Windows 路径 `C:\Users\...` 在图片加载失败提示中不再丢失反斜杠
- **聊天页折叠侧边栏后不自适应** — 折叠主侧边栏后聊天页面现在正确撑满全宽
- **Gateway 状态横条延迟** — WebSocket 连接成功后立即刷新 Gateway 状态，不再等待 30 秒轮询周期
- **版本列表加载失败** — 修复 npm registry 返回 gzip 压缩响应时 `error decoding response body` 错误（reqwest 启用 gzip 解压）
- **配置保存后 Gateway 需手动启动** — 所有页面（模型/渠道/通信等）保存 openclaw.json 后自动重载 Gateway（防抖 3 秒），不再需要手动点启动按钮
- **dev.ps1 启动脚本报错** — 修复 PowerShell 解析 emoji 字符时的编码错误

### 新功能 (Features)

- **托管 Agent** — 聊天页新增「⊕ 托管」按钮，可设定任务目标后让 AI 自动循环引导 OpenClaw 执行：
  - 内置系统提示词，明确调度 Agent 的身份和职责
  - 可视化滑块设置最大回复次数（5-200 或 ∞ 无限）
  - 定时自动停止（开关 + 滑块 + 倒计时进度条）
  - 上下文自动压缩（超过 20 条历史自动压缩为摘要）
  - OpenClaw 回复包含「完成/停止」时自动停止循环
  - 单按钮启动/停止切换，运行时输入框自动锁定

### 改进 (Improvements)

- **Toast 通知样式** — 从半透明毛玻璃改为实底+边框+阴影，暗色模式兼容性更好
- **聊天输入框增大** — 最小高度 44px，最大高度 200px，输入体验更舒适

## [0.9.5] - 2026-03-17

### 修复 (Fixes)

- **仪表盘加载卡住** — 从其他页面返回仪表盘时不再永远显示加载占位符，添加错误捕获和重试按钮 (#96)
- **Gemini 模型配置崩溃** — Google Gemini 的 api 类型从错误的 `google-gemini` 修正为 `google-generative-ai`，与上游 OpenClaw 配置规范一致 (#93)
- **聊天代码下划线消失** — Markdown 渲染器的下划线转斜体正则改为 word-boundary 匹配，`my_variable` 等标识符不再被误转 (#92)
- **聊天发送前校验** — Gateway 未就绪时点击发送按钮会提示警告，而非静默失败
- **聊天页空值防御** — `createStreamBubble`、`renderAttachments`、`showPageGuide`、`loadHistory` 等 8 处空值检查，防止快速切页时报错
- **WebSocket 重复连接** — 添加 `_connecting` 状态标记和 `connect()` 防重入守卫，避免重复发起连接

### 新功能 (Features)

- **工具调用渲染** — 聊天消息中的 AI 工具调用（tool call）以可折叠卡片形式展示，包含工具名、状态、时间、参数和结果详情
- **自动滚动控制** — 用户向上滚动查看历史消息时，新回复不再强制跳到底部；点击 ↓ 按钮恢复自动跟随

### 改进 (Improvements)

- **WebSocket 全局单例** — `wsClient` 改为 `window` 级单例，防止热更新时创建重复实例
- **Docker 部署文档** — 新增 FAQ：面板内安装 OpenClaw 失败的原因和解决方案（推荐一体镜像或 Dockerfile 预装）

### 安全 (Security)

- **quinn-proto 漏洞修复** — 更新 quinn-proto 0.11.13 → 0.11.14，修复 QUIC transport parameter 解析 panic (GHSA-6xvm-j4wr-6v98)

## [0.9.4] - 2026-03-17

### 新功能 (Features)

- **OpenClaw 独立安装包** — 全新 standalone 安装方式，自带 Node.js 运行时，零依赖、无需 npm，下载即用。支持 Windows/macOS/Linux/树莓派
- **安装方式选择器** — 初始设置页新增安装方式下拉：自动选择（推荐）/ CDN 加速 / GitHub / npm 编译，汉化版专属
- **GitHub 下载模式** — 支持从 GitHub Releases 下载独立安装包，CDN 不可用时的备选方案
- **动态版本查询** — 安装时动态查询 latest.json 获取最新版本，不怕旧资源被删除

### 改进 (Improvements)

- **默认汉化版** — 未安装状态默认识别为汉化优化版（而非官方版），更符合国内用户习惯
- **CherryStudio 干扰过滤** — CLI 检测过滤第三方 openclaw 二进制（如 CherryStudio），避免误识别
- **安装日志安全** — 日志不再暴露 R2 完整下载地址，防止被恶意利用
- **卸载兼容增强** — 卸载同时清理 standalone 安装目录和 npm 全局安装，覆盖所有可能路径
- **macOS 免 sudo** — standalone 安装到用户目录（~/.openclaw-bin），解决 macOS npm 全局安装权限不足问题
- **官网独立安装包入口** — README 和 docs/index.html 下载区新增独立安装包说明和下载按钮

## [0.9.3] - 2026-03-16

### 修复 (Fixes)

- **仪表盘版本显示"未知"** — 修复 coreP Promise 解构顺序错误（config 和 version 互换），导致版本卡片无法正确读取版本信息
- **Agent 管理"暂无 Agent"** — OpenClaw 的 main agent 是隐式的（不在 agents.list 中），list_agents 现在始终自动插入 main agent
- **Agent 模型显示 [object Object]** — 正确解析 model 对象的 primary 字段，兼容字符串和对象两种格式
- **定时任务触发/编辑/删除失败** — cron.run/update/remove RPC 参数从 id 修正为 jobId，匹配 Gateway schema
- **聊天会话列表消失** — 恢复 chat header 中的 sidebar toggle 按钮（PR#88 将按钮移入 sidebar 内导致折叠后无法展开）
- **Gateway 启动失败 Unknown config keys** — stripUiFields 现在清理根层级的 ClawPanel 内部字段（version info），防止污染 openclaw.json
- **Docker 安装超时** — npm 镜像源不再 fallback 到海外 registry.npmjs.org，优先使用国内 npmmirror
- **SkillHub CLI 检测误报"请先安装"** — 检测参数从 --version 修正为 --cli-version
- **消息渠道配置被仪表盘覆盖** — 仪表盘自愈逻辑用缓存 config 覆盖文件导致 channels 丢失，现在先读取最新配置再 patch

### 改进 (Improvements)

- **ARM 设备性能优化** — in-flight 请求去重防止进程堆积、后端 serverCached 缓存、Gateway 轮询降频（15s→30s）、get_status_summary 改为直接读文件不走 CLI
- **R2 CDN 安装加速** — 新增 Cloudflare R2 预装归档下载（dl.qrj.ai），Windows 安装从 3-10 分钟降至 1-2 分钟
- **模型添加体验优化** — 快捷添加改为模型选择弹窗，用户可自主勾选需要的模型

## [0.9.2] - 2026-03-16

### 新功能 (Features)

- **SkillHub + ClawHub 双源技能管理** — Skills 页面新增已安装/搜索安装 Tab 切换，支持 SkillHub 和 ClawHub 双源下拉选择、搜索安装、卸载功能
- **SkillHub CLI 集成** — 新增 SkillHub 检测、安装、搜索、安装 Skill 的完整后端命令链（Rust + Web 双模式）
- **消息渠道多 Agent 绑定展示** — 已接入列表现在显示所有绑定的 Agent 标签，不再只显示第一个
- **消息渠道快速绑定 Agent** — 已接入平台点击"绑定新 Agent"弹出简化的 Agent 选择弹窗，无需重新填写凭证
- **消息渠道多账号支持（飞书）** — 后端 save_messaging_platform 支持 accountId 参数，可将不同飞书应用绑定到不同 Agent
- **NVM_SYMLINK 环境变量支持** — Windows 下 nvm 用户的 Node.js 路径检测更可靠

### 修复 (Fixes)

- **Skills JSON 解析修复** — extractCliJson 函数正确处理 CLI 输出中混入的 Node.js 警告信息
- **`--verbose` 日志污染** — 移除 openclaw skills 命令中多余的 --verbose 参数，避免输出被 npm 日志污染
- **SkillHub 搜索结果解析** — 修复实际 CLI 输出格式与预期不符导致的搜索结果为空
- **Windows cmd /c 兼容** — SkillHub/npx/ClawHub 命令在 Windows 上正确通过 cmd /c 调用
- **Cron delivery 参数格式** — 定时任务投递参数修复为正确的 mode+to+channel 格式
- **白屏安全网** — boot() 增加 try-catch 和 splash 超时检测，WebView2 加载失败时不再白屏

### 改进 (Improvements)

- **Git HTTPS 重写规则扩展** — 从 6 条扩展到 14 条，覆盖 GitHub/GitLab/Bitbucket 的所有 SSH/Git 协议变体
- **Agent 管理直接读 openclaw.json** — 不再通过 CLI 获取 Agent 列表，响应速度大幅提升
- **记忆文件直接读 openclaw.json** — Agent workspace 路径从配置文件直接解析，避免 CLI 调用阻塞
- **NSIS 中文语言选择器** — Windows 安装包默认中文，支持语言选择
- **WebView2 内嵌引导安装** — NSIS 安装包内嵌 WebView2 bootstrapper，离线环境也能安装
- **模型添加体验优化** — 模型页面快捷添加改为模型选择弹窗，用户可自主勾选需要的模型
- **助手系统提示词精简** — 移除冗余信息，聚焦技术支持核心能力

## [0.8.6] - 2026-03-13

### 修复 (Fixes)

- **切换汉化版 SSH 认证失败** — npm install 子进程现通过 `GIT_CONFIG_COUNT` 环境变量强制注入 HTTPS insteadOf 规则，确保即使全局 git config 未生效（Windows PATH 问题等），SSH→HTTPS 替换也能在 npm 子进程中工作
- **#58 定时任务触发错误** — 修复 `fetchJobs` 中 `id: j.name || j.id` 导致自定义名称的任务无法触发（感谢 @axdlee）
- **#63 systemd 部署找不到 OpenClaw** — 文档改用 `$(which node)` 动态路径 + `Environment=PATH` 确保 systemd 服务能找到 Node.js 和 OpenClaw CLI
- **#64 Skills 页面 JSON 解析错误** — `openclaw skills list --json` 输出混入 Node.js 警告时不再报错，新增 `extract_json` 提取有效 JSON 对象
- **CI rustfmt/clippy 跨平台警告** — 修复 `unused_imports`（BufRead/BufReader 移入 cfg block）、`needless_return`×3、`and_then→map`

### 改进 (Improvements)

- **错误诊断更精准** — SSH 错误诊断改用更严格的匹配（`permission denied`、`publickey`、`host key verification`），不再被 npm verbose 日志中的 `git@` 字样误触发
- **README 文档增强** — 新增「快速上手」4 步指南、Web 版部署指南（含 Nginx 配置示例）、消息渠道配置指南、FAQ 扩充 6 个常见问题

## [0.8.5] - 2026-03-13

### 修复 (Fixes)

- **Web 模式渠道配对报错** — 补全 `pairing_list_channel` / `pairing_approve_channel` 后端 handler，飞书/钉钉配对审批不再报"未实现的命令"
- **Web 模式插件状态报错** — 补全 `get_channel_plugin_status` / `install_channel_plugin` handler，QQ 机器人等插件保存不再 404
- **Web 模式初始设置缺失** — 补全 `check_git` / `auto_install_git` / `configure_git_https` / `guardian_status` / `invalidate_path_cache` handler，Web 部署全流程可用

### 改进 (Improvements)

- **Web 模式 handler 100% 覆盖** — dev-api.js 现已覆盖 tauri-api.js 中所有命令，Web 部署不再出现"未实现的命令"错误

## [0.8.4] - 2026-03-13

### 改进 (Improvements)

- **移除龙虾军团入口** — 精简产品功能，移除 Docker 集群管理页面及相关军事化主题 UI，聚焦"简单好用"的核心体验
- **前端瘦身** — 删除 3 个专用模块（docker.js / docker-tasking.js / pixel-roles.js），pages.css 减少约 700 行，tauri-api.js 清理 30 个未使用 API 方法

## [0.8.3] - 2026-03-12

### 修复 (Fixes)

- **默认安装改为原版** — 版本选择器默认选中「原版」（official），原版排在汉化版前面
- **CI Clippy 兼容** — Linux root 检测从 `unsafe libc::geteuid()` 改为 `std::env::var("USER")`，移除 libc 依赖

## [0.8.2] - 2026-03-12

### 修复 (Fixes)

- **接口地址不再强制拼接 /v1** — 火山引擎（/v3）等第三方 API 不再被错误追加 /v1，仅 Ollama（端口 11434）自动补全
- **OpenClaw 升级 SSH 失败** — 增加 `git://` 和 `git+ssh://` 协议重定向到 HTTPS，`--unset-all` + `--add` 确保 4 条规则全部生效
- **飞书插件安装失败** — 新增内置插件检测（`is_plugin_builtin`），已内置时自动跳过 npm install
- **飞书保存 ReferenceError** — 修复 `overlay is not defined`（应为 `modal`），修复表单收集不支持 `<select>` 字段
- **飞书插件版本持久化** — 切换官方/内置插件后重新打开弹窗不再丢失选择，自动检测已安装的插件版本
- **龙虾军团 Docker 检测报错** — 修复桌面版 Tauri 模式下返回 HTML 导致 JSON 解析失败，新增「需要 Web 部署模式」专属指引
- **聊天重复消息** — 新增 runId 去重机制，防止 Gateway 多次触发同一消息产生重复气泡
- **定时任务 RPC 参数** — `cron.remove` / `cron.run` / `cron.update` 参数从 `name` 修正为 `id`
- **消息渠道操作响应慢** — `save` / `toggle` / `remove` 的 Gateway 重载改为后台异步执行，API 立即返回
- **消息渠道 toggle 不刷新** — 扩展缓存失效范围至 `read_openclaw_config` + `read_platform_config`
- **Linux 非 root 用户 sudo** — `npm_command()` 自动检测 `euid != 0` 并加 `sudo`
- **Control UI 远程访问** — 动态使用浏览器域名/IP 替代硬编码 `127.0.0.1`，自动附带 Gateway auth token
- **npm 镜像源降级重试** — 淘宝源安装失败时自动切换到官方源重试
- **QQ 插件 native binding** — 检测到 OpenClaw CLI 原生依赖缺失时给出友好提示和修复命令
- **错误诊断增强** — exit 128 区分 SSH/Git 未安装；新增 native binding 检测

### 新功能 (Features)

- **关于页面公司信息** — 新增「关于我们」板块：武汉晴辰天下网络科技有限公司
- **模型预设共享模块** — 提取 `src/lib/model-presets.js`，消除 models.js 和 assistant.js 重复维护
- **飞书双插件支持** — 内置插件（聊天入口）或飞书官方插件（操作文档/日历/任务）可选
- **晴辰助手快捷选择** — 设置弹窗新增 OpenAI / DeepSeek / Ollama 等服务商一键填充按钮

### 改进 (Improvements)

- **官网下载链接动态化** — 从 `latest.json` 自动获取最新版本号，走 `claw.qt.cool/proxy/dl/` 国内代理
- **Linux 部署文档完善** — 升级指南增加 Gitee 镜像、sudo 权限说明、淘宝源降级说明
- **linux-deploy.sh** — Gitee clone fallback + sudo npm + 淘宝源 registry + 官方源降级

## [0.8.0] - 2026-03-12

### 新功能 (Features)

- **Ollama 本地模型兼容** — 自动规范化 Ollama baseUrl（追加 `/v1`），打开模型配置页时自动修复存量配置，解决 HTTP 404 问题
- **Git 自动检测与安装** — 初始化引导新增 Git 检测步骤，支持一键安装（Windows winget / macOS xcode-select / Linux apt/yum/dnf/pacman），安装失败提供分平台手动安装指引
- **Git SSH→HTTPS 自动配置** — 检测到 Git 已安装后自动配置 HTTPS 替代 SSH（3 条 insteadOf 规则），彻底解决国内用户 SSH 不通导致依赖安装失败的问题
- **Gitee 国内镜像** — 部署脚本、项目链接、贡献页面全面接入 Gitee 镜像（gitee.com/QtCodeCreators/clawpanel），国内用户无需翻墙
- **实时聊天会话重命名** — 双击会话名称可内联编辑，本地缓存不影响 Gateway 数据，顶部标题同步更新
- **刷新模型按钮** — 聊天页面模型选择器旁新增刷新按钮，手动刷新模型列表
- **本地图片渲染** — AI 发送的本地文件路径图片（如截图）在 Tauri 环境下通过 asset protocol 正确加载

### 修复 (Fixes)

- **环境检测实时生效** — 保存自定义 Node.js 路径后无需重启应用，PATH 缓存从 OnceLock 改为 RwLock 支持运行时刷新
- **Windows 自定义路径优先级** — 修复用户指定的 Node.js 路径被系统 PATH 覆盖的问题（自定义路径现在排最前）
- **模型加载超时兜底** — 读取模型配置增加 8 秒超时，不再无限停在"加载模型中..."
- **版本更新检测降级** — GitHub API 失败时自动降级到 Gitee API，检测失败显示"前往官网下载"按钮
- **重置会话确认框** — 点击重置按钮弹出确认对话框，防止误操作清空聊天记录

### 改进 (Improvements)

- **卡片式会话列表** — 会话列表从简单文本改为卡片式布局，显示 Agent 标签、消息数量、相对时间（如"3 分钟前"）
- **当前会话高亮** — 活跃会话改为 accent 色边框 + 加粗文字，辨识度大幅提升
- **聊天顶部栏防溢出** — 长标题自动截断显示省略号，操作区不被挤压
- **术语统一** — "智能体" 统一为 "Agent"（聊天/Agent 管理页面）
- **侧边栏重命名** — "AI 助手" 改为 "晴辰助手"
- **baseUrl 自动规范化** — 保存模型配置时自动清理尾部端点路径、追加 /v1，兼容用户粘贴完整 URL
- **官网下载引导** — 版本更新提示统一引导到 claw.qt.cool 官网
- **消息渠道 Agent 绑定** — 每个消息渠道配置弹窗新增 Agent 绑定选择器，通过 openclaw.json `bindings` 配置路由消息到指定 Agent
- **仪表盘概览重设计** — 从双列列表改为 3×2 卡片网格，含主模型/MCP/备份/Agent/配置，点击可跳转对应页面
- **仪表盘 Control UI 卡片** — 新增 OpenClaw 原生面板入口，点击在浏览器中打开 Gateway Web 界面
- **推荐弹窗优化** — 每天最多弹一次，不在聊天/助手页面弹出，弹窗加宽至 500px，4 个社群二维码 Grid 均匀排列
- **Gateway 横幅美化** — 渐变背景色 + 精简文案 + 启动失败显示错误详情和排查入口
- **公益站模型动态获取** — 移除硬编码模型 ID，始终从 API 实时拉取最新模型列表
- **定时任务 cron.jobs 自动修复** — 打开定时任务页面时自动检测并清除无效的 cron.jobs 配置字段

## [0.7.4] - 2026-03-11

### 新功能 (Features)

- **飞书/Lark 消息渠道** — 新增飞书企业消息集成，支持 App ID/Secret 配置、WebSocket 连接、凭证在线校验，附官方教程链接
- **openclaw.json 配置编辑器** — 服务管理页面新增配置文件直编功能，实时 JSON 语法校验，保存前自动备份，支持保存并重启 Gateway
- **定时任务页面** — 注册到侧边栏和路由，通过 Gateway WebSocket RPC 直接管理 cron 任务（创建/编辑/删除/启停/手动触发）
- **Docker 安装引导** — Docker 未连接时按操作系统（Windows/macOS/Linux）显示对应安装步骤和下载链接

### 修复 (Fixes)

- **#35 模型列表拉取崩溃** — 修复 Web 模式下 `_normalizeBaseUrl` 因 `this` 为 undefined 导致的 `Cannot read properties of undefined` 错误
- **消息渠道 Web 模式后端缺失** — 补全 `dev-api.js` 中全部消息渠道 API（list/read/save/remove/toggle/verify），修复 Web/Docker 模式下消息渠道页面 404
- **消息渠道弹窗溢出** — 接入步骤改为可折叠 `<details>`，modal 内容区域支持滚动
- **定时任务侧边栏图标缺失** — 补充 clock SVG 到侧边栏图标映射

### 改进 (Improvements)

- **定时任务按钮交互** — toggle/delete 按钮添加 loading 状态反馈
- **记忆模块切换动画** — Agent 切换和分类切换时显示骨架屏加载动画

## [0.7.3] - 2026-03-10

### 修复 (Fixes)

- **#32 Cookie 解析崩溃** — 修复 Authelia 等反代注入的非法 percent-encoding cookie 导致服务崩溃
- **#31 Gateway 重启丢失 CORS 配置** — `allowedOrigins` 改为合并模式，不再覆盖用户已有配置
- **#25 Windows 终端窗口闪烁** — 补全 Skills 安装/搜索、进程列表、端口检测的 `CREATE_NO_WINDOW` 标志
- **#33 模型测试误报失败** — 非认证 HTTP 错误（400/422）不再误报为失败，兼容阿里 Coding Plan 等提供商
- **#29 反代 WebSocket 协议不适配** — 自动检测 HTTPS 环境使用 `wss://`，龙虾军团面板链接协议自适应
- **#23 实时聊天会话列表自动收起** — 切换会话后侧边栏保持展开，提升多会话切换效率

### 改进 (Improvements)

- **模型测试响应格式兼容** — 新增 DashScope `output.text` 格式支持，reasoning 模型兼容增强

## [0.7.2] - 2026-03-10

### 新功能 (Features)

- **消息渠道管理** — 新增独立「消息渠道」页面，支持在面板内集中管理外部消息接入
- **内置 QQ 机器人接入** — 支持直接配置 QQ 机器人，并内置 QQBot 社区插件安装流程
- **Telegram / Discord 渠道配置** — 支持凭证填写、在线校验、保存后自动重载 Gateway 生效

### 改进 (Improvements)

- **版本号同步到 0.7.2** — 官网下载区、桌面端版本信息和构建配置统一升级到 0.7.2
- **渠道体验优化** — 本轮对外聚焦消息渠道能力，突出内置 QQ 机器人与统一接入体验

## [0.7.0] - 2026-03-08

### 新功能 (Features)

- **OpenClaw 版本管理** — 支持安装/升级/降级/切换版本，汉化版与原版自由选择，版本号从 npm registry 实时拉取
- **版本选择器弹窗** — 可视化选择目标版本，自动判断操作类型（安装/升级/降级/切换/重新安装）
- **Headless Web 服务器** — 新增 `npm run serve` 独立 Node.js 静态服务器，替代 `npx vite`，用于 Linux 无桌面部署
- **扩展工具管理** — Skills 页面全新设计，支持浏览、安装、卸载 MCP 工具
- **前端热更新基础设施** — Release 自动构建 web 包，支持 OTA 检查与回退

### 改进 (Improvements)

- **macOS Gatekeeper 提示优化** — 官网 + README 强调「先拖入应用程序」，新增 `~/Downloads` 路径备选命令
- **部署文档统一** — `linux-deploy.sh/md`、`docker-deploy.md`、`README.md` 全部改为 `npm run serve`
- **弹窗标题动态化** — 安装/升级/降级/卸载操作各自显示准确标题，关闭弹窗后自动刷新页面
- **跨平台兼容** — `serve.js` 路径分隔符使用 `path.sep`，确保 Windows/Linux/macOS 通用
- **AI 助手危险工具确认** — 执行系统命令等高风险操作前弹出二次确认

## [0.6.0] - 2026-03-07

### 新功能 (Features)

- **公益 AI 接口计划** — 内置免费 AI 接口（gpt.qt.cool），GPT-5 全系列模型一键接入，Token 费用由项目组承担
- **Agent 灵魂借尸还魂** — AI 助手可从 OpenClaw Agent 加载完整灵魂（SOUL / IDENTITY / USER / AGENTS / TOOLS），继承人格与记忆
- **知识库注入** — 自定义 Markdown 知识注入 AI 助手，对话时自动激活
- **AI 工具权限管控** — 工具调用权限三档可调（完整 / 受限 / 禁用），危险操作二次确认
- **全局 AI 浮动按钮** — 任意页面错误自动捕获，一键跳转 AI 助手分析诊断
- **一键部署脚本** — `deploy.sh` 支持 curl/wget 双模式，适配 Docker / WSL / Linux 环境

### 改进 (Improvements)

- **安装失败诊断增强** — Rust 后端收集 stderr 最后 15 行，JS 端延迟 150ms 确保完整日志捕获；新增 ENOENT(-4058)、权限、网络等详细诊断
- **UI 图标统一** — 全面替换 emoji 为 SVG 图标组件（assistant / chat-debug / about / services 等页面）
- **模型配置增强** — 公益接口 Banner + 一键添加全部模型，批量连通性测试
- **官网全面改版** — Hero 换为 AI 助手、Showcase 8 行 + Gallery 6 格重新编排、全部文案重写、新增活动板块和抖音社群
- **开发模式增强** — dev-api.js Mock API 大幅扩展，支持 AI 助手全流程调试

## [0.5.6] - 2026-03-06

### 安全修复 (Security)

- **dev-api.js 命令注入漏洞** — `search_log` 的 `query` 参数直接拼入 `grep` shell 命令，可注入任意系统命令。改为纯 JS 字符串匹配实现
- **dev-api.js 路径遍历漏洞** — `read_memory_file` / `write_memory_file` / `delete_memory_file` 未校验路径，可通过 `../` 读写任意文件。新增 `isUnsafePath()` 检查（与 Rust 端 `memory.rs` 对齐）
- **Gateway allowedOrigins 过于宽松** — `patch_gateway_origins()` 设置 `["*"]` 允许任何网页连接本地 Gateway WebSocket。收紧为仅允许 Tauri origin + `localhost:1420`

### 改进 (Improvements)

- **AI 助手审计日志** — `assistant_exec` / `assistant_read_file` / `assistant_write_file` 新增操作审计日志，记录到 `~/.openclaw/logs/assistant-audit.log`
- **connect frame 版本号** — `device.rs` 中 `userAgent` 和 `client.version` 从硬编码 `1.0.0` 改为编译时读取 `Cargo.toml` 版本
- **enhanced_path() 性能优化** — 使用 `OnceLock` 缓存结果，避免每次调用都扫描文件系统

## [0.5.5] - 2026-03-06

### 修复 (Bug Fixes)

- **Linux Gateway 服务管理不可用 (#7, #10)** — 新增 `linuxCheckGateway()`（ss → lsof → /proc/net/tcp 三级 fallback）、`linuxStartGateway()`（detached 子进程）、`linuxStopGateway()`（SIGTERM），所有 handler 分支加入 Linux 支持；修复 `reload_gateway` / `restart_gateway` 错误执行 `systemctl restart clawpanel`（重启面板而非 Gateway）的问题
- **systemd 环境下 OpenClaw CLI 检测失败 (#8)** — 新增 `findOpenclawBin()` 路径扫描，覆盖 nvm / volta / nodenv / fnm / `/usr/local/lib/nodejs` 等所有常见路径，替代仅依赖 `which` 的方式
- **非 root 用户无法部署 ClawPanel (#9)** — `linux-deploy.sh` 支持非 root 安装：普通用户安装到 `$HOME/.local/share/clawpanel`，使用 user-level systemd 服务 + `loginctl enable-linger`；系统包安装通过 `run_pkg_cmd()` 按需 sudo

## [0.4.8] - 2026-03-06

### 修复 (Bug Fixes)

- **macOS Gateway 启动失败 (Bootstrap failed: 5)** — plist 二进制路径过期（如 nvm/fnm 切版本后）导致 `launchctl bootstrap` 报 I/O error。新增回退机制：launchctl 失败时自动改用 CLI 直接启动 Gateway，启动和重启均适用

## [0.4.7] - 2026-03-06

### 修复 (Bug Fixes)

- **fnm 用户 Node.js 检测失败** — 移除错误的 `~/.fnm/current/bin`，改为扫描 `$FNM_DIR/node-versions/*/installation/bin`（macOS/Linux）和 `%FNM_DIR%\node-versions\*\installation`（Windows），兼容 fnm 默认 XDG 路径
- **Release Notes 生成失败** — 中文 commit message 不以 `feat:/fix:` 开头时 `grep` 返回 exit 1，GitHub Actions `pipefail` 导致脚本终止，已用 `|| true` 修复

## [0.4.6] - 2026-03-06

### 修复 (Bug Fixes)

- **严重：mode 字段位置错误导致 Gateway 无法启动** — `"mode": "local"` 被错误写入 `openclaw.json` 顶层，OpenClaw 报 `Unrecognized key: "mode"`。正确位置是 `gateway.mode`，已修复所有写入点（init_openclaw_config、dashboard 自愈、setup 安装流程）
- **旧版配置自动修复** — 仪表盘加载时自动删除错误的顶层 `mode` 字段并移入 `gateway.mode`，已安装用户无需手动编辑

## [0.4.5] - 2026-03-06

### 修复 (Bug Fixes)

- **nvm 用户 Node.js/CLI 检测失败** — `enhanced_path()` 新增扫描 `~/.nvm/versions/node/*/bin`（macOS/Linux）和 `%APPDATA%\nvm\*`（Windows），从 Finder/桌面启动也能找到 nvm 安装的 Node.js
- **Tauri v2 参数名不匹配** — `check_node_at_path`、`save_custom_node_path` 及所有 memory 函数的 snake_case 参数改为 camelCase，修复手动指定 Node.js 路径报 `missing required key` 的问题
- **Windows OpenClaw CLI 检测遗漏** — `is_cli_installed()` 仅检查 `%APPDATA%\npm\openclaw.cmd`，新增通过 PATH 运行 `openclaw --version` 兜底，兼容 nvm、自定义 prefix 等安装方式
- **Agent 管理/记忆文件页面晦涩错误** — `No such file or directory (os error 2)` 替换为中文提示「OpenClaw CLI 未找到，请确认已安装并重启 ClawPanel」

### 新增 (Features)

- **初始设置自动创建配置文件** — 检测到 CLI 已装但 `openclaw.json` 不存在时，自动创建含合理默认值的配置文件（mode:local, tools:full 等），无需手动执行 `openclaw configure`
- **一键初始化配置按钮** — 自动创建失败时，设置页第三步显示「一键初始化配置」按钮作为手动备选
- **ClawPanel Web 版部署文档** — 新增 Linux 一键部署脚本和 Docker 部署指南，官网增加文档中心

## [0.4.4] - 2026-03-06

### 新增 (Features)

- **Agent 工具权限配置** — Gateway 配置页新增「工具权限」区域，可选完整权限（full）/ 受限模式（limited）/ 禁用工具（none），以及会话可见性设置
- **工具权限自愈** — 安装/升级后自动设置 `tools.profile: "full"` + `tools.sessions.visibility: "all"`，老用户打开面板也会自动补全，避免 OpenClaw 2026.3.2 新版默认关闭工具导致不好用

## [0.4.3] - 2026-03-06

### 修复 (Bug Fixes)

- **Gateway 首次安装后无法启动** — 安装流程未设置 `mode: "local"`，导致 Gateway 不知道以什么模式运行。现在安装完成后自动写入，仪表盘加载时也会自愈补全

## [0.4.2] - 2026-03-06

### 修复 (Bug Fixes)
- **Windows Node.js 检测失败** — `enhanced_path()` 扩展为跨平台，Windows 上自动扫描 Program Files、LOCALAPPDATA、APPDATA、常见盘符（C/D/E/F）下的 Node.js 安装路径
- **Git SSH 导致安装失败 (exit 128)** — npm 依赖使用 SSH 协议拉取 GitHub 仓库，用户没配 SSH Key 时报 `Permission denied (publickey)`。安装前自动执行 `git config --global url.https://...insteadOf ssh://...` 切换为 HTTPS
- **npm 安装失败无引导** — 安装/升级 OpenClaw 失败时仅显示"安装失败"，现在自动诊断错误类型（Git SSH 权限 / Git 未安装 / EPERM 文件占用 / MODULE_NOT_FOUND 安装不完整 / ENOENT / 权限不足 / 网络错误 / 缓存损坏）并给出具体修复命令

### 优化 (Improvements)

- **Node.js 路径扫描** — 检测不到 Node.js 时提供「自动扫描」按钮，扫描 C/D/E/F/G 盘常见安装路径（含 AI 工具目录），找到后一键选用
- **手动指定 Node.js 路径** — 用户可手动输入 Node.js 安装目录，检测通过后自动保存到 `~/.openclaw/clawpanel.json`，后续所有命令自动使用
- **跨平台检测引导** — 安装引导页 Node.js 检测失败时，macOS 提示从终端启动，Windows 提示重启 ClawPanel 或检查 PATH
- **错误诊断模块** — 新增 `error-diagnosis.js` 共享模块，安装引导页和服务管理页共用错误诊断逻辑
- **README 常见问题** — 新增 7 个常见安装问题的排查指南

## [0.4.1] - 2026-03-06

### 修复 (Bug Fixes)

- **macOS Node.js 检测失败** — Tauri 从 Finder 启动时 PATH 不含 `/usr/local/bin`、`/opt/homebrew/bin` 等常见路径，导致 `check_node`、`npm_command`、`openclaw_command` 找不到命令。新增 `enhanced_path()` 补充 nvm/volta/nodenv/fnm/n 等 Node.js 管理器路径

## [0.4.0] - 2026-03-05

### 新增 (Features)

- **Gateway 进程守护** — 检测到 Gateway 意外停止时自动重启（最多 3 次，60s 冷却期），用户主动停止不干预
- **守护恢复横幅** — 连续重启失败后顶部弹出恢复选项（重试启动 / 从备份恢复 / 服务管理 / 查看日志）
- **配置文件自愈** — 读取 `openclaw.json` 时自动剥离 UTF-8 BOM，JSON 损坏时自动从 `.bak` 恢复
- **双配置同步** — 保存模型配置时自动同步到 agent 运行时注册表（`models.json`），包括新增/修改/删除 provider 和 model
- **流式输出安全超时** — 90 秒无新数据自动结束流式输出，防止 UI 卡死
- **聊天响应耗时显示** — AI 回复时间戳后显示响应耗时（如 `20:09 · 1.7s`）
- **跨天时间显示** — 非当天消息显示日期（如 `03-04 20:09`），当天仅显示时间
- **仪表盘自动刷新** — Gateway 状态变化时自动刷新仪表盘数据，无需手动刷新

### 修复 (Bug Fixes)

- **401 无效令牌** — 修复 `models.json`（agent 运行时注册表）与 `openclaw.json` provider 配置不同步导致的认证失败
- **删除模型后 Gateway 崩溃** — 删除模型/渠道后自动切换主模型到第一个可用模型，同步清理 `models.json` 中已删除的 provider 和 model
- **WebSocket 连接被拒** — `allowedOrigins` 改为通配符 `["*"]`，兼容所有 Tauri 运行模式
- **模型测试触发 Gateway 重启** — 测试结果保存改用 `saveConfigOnly`，不再触发不必要的重启
- **主模型配置不生效** — `applyDefaultModel` 同步更新到各 agent 的模型覆盖配置，防止 agent 级别旧值覆盖全局默认
- **WS 代理报错刷屏** — Vite 配置静默处理 Gateway 不可达时的 proxy error
- **历史图片丢失提示** — 刷新后 Gateway 不返回图片原始数据时显示友好提示

### 优化 (Improvements)

- **拖拽排序重写** — 模型拖拽排序改用 Pointer Events 实现，兼容 Tauri WebView2/WKWebView
- **用户消息附件保存** — 发送的图片附件保存到本地缓存，支持页面内恢复

## [0.3.0] - 2026-03-04

### 新增 (Features)

- **Gateway 认证模式切换** — 支持 Token / 密码双认证模式，卡片式选项可视化配置
- **GitHub Pages 全面重写** — 零 CDN 依赖（移除 Tailwind/Google Fonts），纯 CSS 实现，页面秒开
- **社区交流板块** — 新增 QQ 群 / 微信群二维码、Discord / 元宝派 / GitHub Discussions 等社区入口
- **10 张演示截图** — GitHub Pages 与 README 同步集成功能截图，含交互式灯箱与 hover 特效
- **高级视觉特效** — 粒子上升动画、旋转彩虹边框、鼠标追光、浮动光球、透视英雄图等纯 CSS/JS 实现

### 修复 (Bug Fixes)

- **origin not allowed 自动修复** — WebSocket 握手阶段的 origin 拒绝错误现在正确触发自动配对修复
- **防止自动配对死循环** — 限制自动配对最多尝试 1 次，失败后显示连接遮罩而非无限重连
- **诊断页修复按钮反馈** — 「一键修复配对」按钮增加 loading 状态和日志面板自动滚动
- **Logo 加载修复** — GitHub Pages 使用本地 logo.png，修复私有仓库无法加载的问题
- **亮色模式按钮文字** — 修复 glow-border 按钮在亮色模式下文字不可见的问题

### 优化 (Improvements)

- **README 社区板块** — 新增二维码展示 + 6 个社区渠道链接表格
- **WebSocket 监听器清理** — connectGateway 调用前清理已有事件监听，防止重复绑定

## [0.2.1] - 2026-03-04

### 新增 (Features)

- **聊天图片完整支持** — AI 响应中的图片现在可以正确提取和渲染（支持 Anthropic / OpenAI / 直接格式）
- **图片灯箱查看** — 点击聊天中的图片可全屏查看，支持 ESC 关闭
- **会话列表折叠** — 聊天页面侧边栏支持点击 ≡ 按钮收起/展开，带平滑过渡动画
- **参与贡献入口** — 关于页面新增「参与贡献」区块，包含提交 Issue、提交 PR、贡献指南等快捷链接

### 修复 (Bug Fixes)

- **聊天历史图片丢失** — `extractContent` / `dedupeHistory` / `loadHistory` 现在正确提取和渲染历史消息中的图片
- **流式响应图片丢失** — delta / final 事件处理新增 `_currentAiImages` 收集，`resetStreamState` 正确清理
- **私有仓库更新检测** — 检查更新失败时区分 403/404（仓库未公开）和其他错误，显示友好提示

### 优化 (Improvements)

- **开源文档完善** — 新增 `SECURITY.md` 安全政策，同步版本号至 0.2.x，补充项目元数据
- **仪表盘分波渲染** — 9 个 API 改为三波渐进加载，关键数据先显示，消除白屏等待

## [0.2.0] - 2026-03-04

### 新增 (Features)

- **ClawPanel 自动更新检测** — 关于页面自动检查 ClawPanel 最新版本，显示更新链接
- **系统诊断页面** — 全面检测系统状态（服务、WebSocket、Node.js、设备密钥），一键修复配对
- **聊天连接引导遮罩** — WebSocket 连接失败时显示友好引导界面，提供「修复并重连」按钮，替代原始错误消息
- **图片上传与粘贴** — 聊天页面支持附件上传和 Ctrl+V 粘贴图片，支持多模态对话

### 修复 (Bug Fixes)

- **首次启动 origin 拒绝** — 修复 `autoPairDevice` 在设备密钥不存在时提前退出、未写入 `allowedOrigins` 的问题
- **Gateway 配置不生效** — 写入 `allowedOrigins` 后自动 `reloadGateway`，确保新配置立即生效
- **WebSocket 自动修复** — `_autoPairAndReconnect` 补充 `reloadGateway` 调用，修复自动配对后仍被拒绝的问题
- **wsClient.close 不存在** — 修正为 `wsClient.disconnect()`
- **远程模型缺少视觉支持** — 添加模型时 `input` 改为 `['text', 'image']`
- **连接级错误拦截** — 拦截 `origin not allowed`、`NOT_PAIRED` 等连接级错误，不再作为聊天消息显示

### 优化 (Improvements)

- **仪表盘分波渲染** — 9 个 API 请求改为三波渐进加载，关键数据先显示，消除打开时的白屏等待
- **全页面骨架屏** — 所有页面添加 loading-placeholder 骨架占位，提升加载体验
- **页面清理函数** — models.js 添加 `cleanup()` 清理定时器和中止控制器，防止内存泄漏
- **发布工作流增强** — release.yml 生成分类更新日志、可点击下载链接、首次使用指南

## [0.1.0] - 2026-03-01

首个公开发布版本，包含 OpenClaw 管理面板的全部核心功能。

### 新增 (Features)

- **仪表盘** — 6 张状态卡片（Gateway、版本、Agent 舰队、模型池、隧道、基础服务）+ 系统概览面板 + 最近日志 + 快捷操作
- **服务管理** — OpenClaw 服务启停控制、版本检测与一键升级（支持官方/汉化源切换）、Gateway 安装/卸载、npm 源配置（淘宝/官方/华为云）、配置备份管理（创建/恢复/删除）
- **模型配置** — 多服务商管理（支持 OpenAI/Anthropic/DeepSeek/Google 预设）、模型增删改查、主模型与 Fallback 选择、批量连通性测试与延迟检测、拖拽排序、自动保存 + 撤销栈（最多 20 步）
- **网关配置** — 端口配置、运行模式（本地/云端）、访问权限（本机/局域网）、认证 Token、Tailscale 组网选项，保存后自动重载 Gateway
- **Agent 管理** — Agent 增删改查、身份编辑（名称/Emoji）、模型配置、工作区管理、Agent 备份
- **聊天** — 流式响应、Markdown 渲染、会话管理、Agent 选择、快捷指令、WebSocket 连接
- **日志查看** — 多日志源（Gateway/守护进程/审计日志）实时查看、关键词搜索、自动滚动
- **记忆管理** — 记忆文件查看/编辑、分类管理（工作记忆/归档/核心文件）、ZIP 导出、Agent 切换
- **扩展工具** — cftunnel 内网穿透隧道管理（启停/日志/路由查看）、ClawApp 守护进程状态监控、一键安装
- **关于页面** — 版本信息、社群二维码（QQ/微信）、相关项目链接、一键升级入口
- **主题切换** — 暗色/亮色主题，CSS Variables 驱动
- **自定义 Modal** — 全局替换浏览器原生弹窗（alert/confirm/prompt），兼容 Tauri WebView
- **CI/CD** — GitHub Actions 持续集成 + 全平台发布构建（macOS ARM64/Intel、Windows x64、Linux x64）
- **手动发布** — 支持 workflow_dispatch 手动触发构建，填入版本号即可一键发布

### 优化 (Improvements)

- **全局异步加载** — 所有页面 render() 非阻塞返回 DOM，数据在后台异步加载，消除页面切换卡顿
- **路由模块缓存** — 已加载的页面模块缓存复用，二次切换跳过动态 import
- **Tauri API 预加载** — invoke 模块启动时预加载，避免每次 API 调用的动态 import 开销
- **页面过渡动画** — 进入动画（220ms 上滑淡入）+ 退出动画（100ms 淡出），丝滑切换体验
- **Windows 兼容** — Rust 后端通过 `#[cfg(target_os)]` 条件编译支持 Windows 平台（服务管理、版本检测、扩展工具等）
- **Setup 引导模式** — 未安装 OpenClaw 时自动进入引导页面，安装完成后切换到正常模式

### 技术亮点

- 零框架依赖：纯 Vanilla JS，无 React/Vue 等框架
- Tauri v2 + Rust 后端，原生性能
- 玻璃拟态暗色主题，现代化 UI
- 全中文界面与代码注释
- 跨平台支持：macOS (ARM64/Intel) + Windows + Linux
