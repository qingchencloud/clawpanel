<p align="center">
  <img src="public/images/logo.png" width="96" alt="ClawPanel">
</p>

<h1 align="center">ClawPanel</h1>

<p align="center">
  Switch-First 的 AI CLI 與 Agent 統一控制中心 · 本機智慧路由 · 全生命週期維運台
</p>

<p align="center">
  <a href="README.md">🇨🇳 中文</a> | <a href="README.en.md">🇺🇸 English</a> | <strong>🇹🇼 繁體中文</strong> | <a href="README.ja.md">🇯🇵 日本語</a> | <a href="README.ko.md">🇰🇷 한국어</a> | <a href="README.vi.md">🇻🇳 Tiếng Việt</a> | <a href="README.es.md">🇪🇸 Español</a> | <a href="README.pt.md">🇧🇷 Português</a> | <a href="README.ru.md">🇷🇺 Русский</a> | <a href="README.fr.md">🇫🇷 Français</a> | <a href="README.de.md">🇩🇪 Deutsch</a>
</p>

<p align="center">
  <a href="https://github.com/qingchencloud/clawpanel/releases/latest">
    <img src="https://img.shields.io/github/v/release/qingchencloud/clawpanel?style=flat-square&color=6366f1" alt="Release">
  </a>
  <a href="https://github.com/qingchencloud/clawpanel/releases/latest">
    <img src="https://img.shields.io/github/downloads/qingchencloud/clawpanel/total?style=flat-square&color=8b5cf6" alt="Downloads">
  </a>
  <a href="https://github.com/qingchencloud/clawpanel/blob/main/LICENSE">
    <img src="https://img.shields.io/badge/license-AGPL--3.0-blue.svg?style=flat-square" alt="License">
  </a>
</p>

---

<p align="center">
  <img src="docs/v1-apps-paper.png" width="880" alt="ClawPanel v1.0">
</p>

**ClawPanel v1.0** 是面向 AI Coding CLI、IDE 與 Agent 的 **Switch-First 統一控制中心、本機智慧路由與全生命週期維運台**。在單一介面納管 **28 款主流 AI 工具**與 **5 大深度受管引擎**（[OpenClaw](https://github.com/1186258278/OpenClawChineseTranslation)、[Hermes Agent](https://github.com/nousresearch/hermes-agent)、[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)、[OpenCode](https://github.com/anomalyco/opencode)、實驗版 [Pi](https://github.com/earendil-works/pi)），桌面端與純 Web 服務端共享 **84/84 命令契約**與 SQLite WAL 狀態庫，並內建**智慧 AI 助手**。

> 🌐 **官網**: [claw.qt.cool](https://claw.qt.cool/) | 📦 **下載**: [官網下載中心](https://claw.qt.cool/download) | 📚 **文件**: [文件導覽](docs/index.md) | 備用: [GitHub Releases](https://github.com/qingchencloud/clawpanel/releases/latest) | 鏡像: [AtomGit](https://atomgit.com/qingchencloud/clawpanel)

## ✨ v1.0 核心能力

- **🧭 AI 工具台（28 款主流 AI CLI / IDE / Agent）** — 統一納管 Claude Code、Codex CLI、ChatGPT Desktop、Antigravity、Gemini CLI、Grok Build（原 Cursor）、Devin Desktop（原 Windsurf）、Kimi Code、Qwen Code、MiniMax Code、GitHub Copilot CLI、Qoder CLI、Aider、AWS Kiro、Cline、Roo Code、心甜Claw 及 5 大受管引擎（OpenClaw、Hermes Agent、OpenCode、DeepSeek Harness、Pi）；支援已安裝/未安裝篩選、置頂與拖曳排序、一鍵安裝/升級/重裝/解除安裝與全站即時進度及串流日誌。
- **⚡ 本機智慧路由與模型線路** — 四協定（Anthropic Messages / OpenAI Completions / OpenAI Responses / Google Gemini）全串流 SSE 互轉、請求糾偏與 3 態熔斷自動容錯轉移（Failover）；僅內建 ClawPanel 官方通道（`claw.qt.cool` 免配 Key 一鍵登入綁定），自由對接任意第三方或本機模型介面。
- **🧩 共享資產與原子回滾** — 跨工具 MCP 伺服器矩陣、選工具即配的全域 Prompts 工作台、Skills 中心倉（本機探索/GitHub/ZIP 匯入/多工具分發），以及每次寫入前自動 SHA-256 快照與位元組級回滾。
- **📊 流量消費看板 & 全螢幕工作階段瀏覽器** — 多時間窗 KPI 與快取命中率、USD/CNY 即時換算、依工具/模型/線路排行、自訂模型單價表；統一檢索與 Markdown 渲染多工具歷史工作階段並一鍵在終端恢復。
- **🎨 8 套官方進階主題 & 4 種版面系統** — 源自心甜Claw 設計語言的 8 套主題範本（溫潤紙墨、極簡精密、極淨原生·懸浮浮島、深夜指揮艙、森嶼松影、瑞士海報·頂部導覽、星海工坊、暖咖手帳·極簡 Dock），支援 `.clawtheme.json` 主題包互通匯入匯出。
- **🖥️ 跨平台雙執行時（零漂移）** — 桌面端（Rust + Tauri v2，系統匣熱切 + 輕量模式）與純 Web 服務端（Node.js Headless + `node:sqlite`，適配 Linux 伺服器 / ARM64 開發板 / Docker）共享 84/84 命令契約與 SQLite WAL 狀態庫。

### 🌐 官網帳號與官方模型

[claw.qt.cool](https://claw.qt.cool) 是 ClawPanel 的官方網站。連接官網帳號後，可在內建助手與各引擎中直接選用**官方模型**，無需自備 API Key；帳戶積分、使用記錄與邀請獎勵統一在官網管理。自有 Key 與本機設定保持獨立，可隨時切換，也可跳過登入直接使用自有 Key。

### 🔥 開發板 / 嵌入式裝置支援

- **Orange Pi / 樹莓派 / RK3588** — `npm run serve` 即可執行
- **Docker ARM64** — `docker run ghcr.io/qingchencloud/openclaw:latest`
- **Armbian / Debian / Ubuntu Server** — 自動偵測架構
- 無需 Rust / Tauri / GUI；基礎 Web 後端需要 **Node.js 18+**，完整引擎驗證建議使用 Node.js 24.16.0+（24.x），OpenClaw 會按已安裝版本的 `engines.node` 自動檢測

## 🖼️ v1.0.0 介面一覽

<p align="center">
  <a href="docs/v1-apps-paper.png"><img src="docs/v1-apps-paper.png" width="880" alt="AI 工具台 · 溫潤紙墨（預設淺色）"></a>
</p>
<p align="center"><strong>AI 工具台 · 溫潤紙墨（預設淺色）</strong> — <sub>統一納管 28 款主流 AI 工具與 5 大受管引擎，頂部融合本機路由狀態與雙軸篩選排序。</sub></p>

<table>
  <tr>
    <td width="50%" align="center">
      <a href="docs/v1-apps-dark.png"><img src="docs/v1-apps-dark.png" alt="AI 工具台 · 極簡精密（深色 + 設定抽屜）"></a><br>
      <strong>AI 工具台 · 極簡精密（深色 + 設定抽屜）</strong><br>
      <sub>極簡精密深色主題下開啟右側設定抽屜，直覺切換智慧代理、線路池與分級模型。</sub>
    </td>
    <td width="50%" align="center">
      <a href="docs/v1-router.png"><img src="docs/v1-router.png" alt="本機智慧路由與模型線路池"></a><br>
      <strong>本機智慧路由與模型線路池</strong><br>
      <sub>四協定 SSE 互轉代理狀態、ClawPanel 官方通道與第三方 / 本機模型測速及餘額一覽。</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <a href="docs/v1-assets-prompts.png"><img src="docs/v1-assets-prompts.png" alt="共享資產中心 · 全域 Prompts 工作台"></a><br>
      <strong>共享資產中心 · 全域 Prompts 工作台</strong><br>
      <sub>頂部官方圖示工具列一鍵切工具，直讀規則檔案路徑並支援跨工具一鍵啟用同步。</sub>
    </td>
    <td width="50%" align="center">
      <a href="docs/v1-activity.png"><img src="docs/v1-activity.png" alt="流量與消費看板（Usage Observatory）"></a><br>
      <strong>流量與消費看板（Usage Observatory）</strong><br>
      <sub>5 格核心 KPI、快取命中率、14 天互動趨勢圖，以及依工具 / 模型 / 線路三欄拆解。</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <a href="docs/v1-sessions.png"><img src="docs/v1-sessions.png" alt="全螢幕跨工具工作階段瀏覽器"></a><br>
      <strong>全螢幕跨工具工作階段瀏覽器</strong><br>
      <sub>官方圖示應用膠囊篩選、全高度 Markdown 渲染對話流與一鍵終端恢復命令。</sub>
    </td>
    <td width="50%" align="center">
      <a href="docs/v1-themes.png"><img src="docs/v1-themes.png" alt="8 套官方主題範本與 4 種版面"></a><br>
      <strong>8 套官方主題範本與 4 種版面</strong><br>
      <sub>雙欄設定工作台展示 8 套微縮主題預覽卡，支援 `.clawtheme.json` 跨端匯入匯出。</sub>
    </td>
  </tr>
</table>

## 社群

一群對 AI Agent 充滿熱情的開發者和玩家，歡迎加入交流。

<p align="center">
  <a href="https://discord.gg/U9AttmsNHh"><strong>Discord</strong></a>
  &nbsp;·&nbsp;
  <a href="https://t.me/clawpanel"><strong>Telegram 群</strong></a>
  &nbsp;·&nbsp;
  <a href="https://github.com/qingchencloud/clawpanel/discussions"><strong>Discussions</strong></a>
  &nbsp;·&nbsp;
  <a href="https://github.com/qingchencloud/clawpanel/issues/new"><strong>回報 Issue</strong></a>
</p>

## 🧩 深度受管引擎工作台

在工具台點擊任一受管引擎卡片即可進入深度管理介面：

- **🤖 AI 助手（全新）** — 內建 AI 助手，4 種模式 + 8 大工具 + 互動式問答
- **🧩 多引擎架構** — 支援 OpenClaw、Hermes Agent、DeepSeek Harness、OpenCode 與實驗版 Pi，自由切換，各自獨立管理
- **🤖 Hermes Agent 對話** — 內建 Hermes Agent 聊天介面，支援工具呼叫視覺化、檔案系統存取開關、SSE 串流輸出
- **🖼️ 圖片辨識** — 貼上截圖或拖曳圖片，AI 自動辨識分析
- **儀表板** — 系統概覽，即時服務狀態監控，快捷操作
- **服務管理** — OpenClaw / Hermes Gateway 啟停控制、版本偵測與一鍵升級
- **模型設定** — 多服務商管理、批次連通性測試、拖曳排序、自動儲存
- **閘道設定** — 埠口、存取權限、認證 Token、Tailscale
- **訊息頻道** — 統一管理 Telegram、Discord、飛書、釘釘、QQ
- **通訊與自動化** — 訊息設定、廣播策略、Webhook、執行審批
- **使用情況** — Token 用量、API 費用、模型/服務商排行
- **Agent 管理** — Agent 增刪改查、身分編輯、工作區管理
- **聊天** — 串流回應、Markdown 渲染、對話管理
- **定時任務** — Cron 定時執行，多頻道投遞
- **日誌檢視** — 多來源即時日誌與關鍵字搜尋
- **記憶管理** — 記憶檔案檢視/編輯、ZIP 匯出、Agent 切換
- **擴充工具** — cftunnel 隧道管理、ClawApp 狀態監控
- **關於** — 版本資訊、社群入口、相關專案連結

## 下載安裝

前往 [官網下載中心](https://claw.qt.cool/download) 下載最新版本；GitHub Releases 保留為備用下載入口：

| 平台 | 安裝檔 |
|------|--------|
| **Windows** | `.exe` 安裝程式（推薦）或 `.msi` |
| **macOS Apple Silicon** | `.dmg` (aarch64) |
| **macOS Intel** | `.dmg` (x64) |
| **Linux** | `.AppImage` / `.deb` / `.rpm` |

### Linux 伺服器（Web 版）

```bash
curl -fsSL https://raw.githubusercontent.com/qingchencloud/clawpanel/main/scripts/linux-deploy.sh | bash
```

### Docker

```bash
docker run -d --name clawpanel --restart unless-stopped \
  -p 1420:1420 -v clawpanel-data:/root/.openclaw \
  node:24.16.0-slim \
  sh -c "apt-get update && apt-get install -y git && \
    npm install -g openclaw@2026.11.5 --registry https://registry.npmmirror.com && \
    git clone https://github.com/qingchencloud/clawpanel.git /app && \
    cd /app && npm ci && npm run build && npm run serve"
```

## 快速上手

1. **初始設定** — 首次啟動自動偵測 Node.js、Git、OpenClaw。未安裝則一鍵安裝
2. **設定模型** — 新增 AI 服務商（DeepSeek、OpenAI、Ollama 等），測試連線
3. **啟動 Gateway** — 前往服務管理，點擊「啟動」。綠色狀態 = 就緒
4. **開始聊天** — 前往即時聊天，選擇模型後開始對話

## 🤖 AI 助手亮點

可**直接操作系統**的 AI 助手 — 診斷、修復、甚至提交 PR。

### 四種模式

| 模式 | 工具 | 寫入檔案 | 確認 | 適用場景 |
|------|------|---------|------|---------|
| **聊天** 💬 | ❌ | ❌ | — | 純問答 |
| **規劃** 📋 | ✅ | ❌ | ✅ | 讀取設定/日誌，輸出方案 |
| **執行** ⚡ | ✅ | ✅ | ✅ | 正常作業，危險操作需確認 |
| **無限** ∞ | ✅ | ✅ | ❌ | 全自動 |

## 技術架構

| 層級 | 技術 | 說明 |
|------|------|------|
| 前端 | Vanilla JS + Vite 6 | 零框架依賴，輕量快速 |
| 桌面後端 | Rust + Tauri v2 + axum + rusqlite | 原生效能，系統匣熱切，四協定本機路由 |
| Web 後端 | Node.js Headless + `node:sqlite` | 零 GUI 依賴，84/84 命令契約對等（Linux / ARM64 / Docker） |
| 主題與版面 | Pure CSS (CSS Variables) + `claw-ui-pack-v1` | 8 套官方主題 + 4 種導覽版面，支援 `.clawtheme.json` |

## 從原始碼建置

```bash
git clone https://github.com/qingchencloud/clawpanel.git
cd clawpanel && npm install

# 桌面版（需要 Rust + Tauri v2）
npm run tauri dev        # 開發
npm run tauri build      # 正式版

# 僅 Web（無需 Rust）
npm run dev              # 熱更新開發
npm run build && npm run serve  # 正式版
```

國內網路可使用 AtomGit 鏡像：

```bash
git clone https://atomgit.com/qingchencloud/clawpanel.git
```

## 相關專案

| 專案 | 說明 |
|------|------|
| [OpenClaw](https://github.com/1186258278/OpenClawChineseTranslation) | AI Agent 框架 |
| [ClawApp](https://github.com/qingchencloud/clawapp) | 跨平台行動聊天客戶端 |
| [cftunnel](https://github.com/qingchencloud/cftunnel) | Cloudflare Tunnel 工具 |

## 貢獻

歡迎提交 Issue 和 Pull Request。詳見 [CONTRIBUTING.md](CONTRIBUTING.md)。


## Sponsor

If you find this project useful, consider supporting us via USDT (BNB Smart Chain):

<img src="public/images/bnbqr.jpg" alt="Sponsor QR" width="180">

```
0xbdd7ebdf2b30d873e556799711021c6671ffe88f
```

## Contact

- **Email**: [support@qctx.net](mailto:support@qctx.net)
- **Website**: [qingchencloud.com](https://qingchencloud.com)
- **Product**: [claw.qt.cool](https://claw.qt.cool)

## 授權條款

[AGPL-3.0](LICENSE) 開源授權。商用需求請聯繫取得商業授權。

© 2026 QingchenCloud | [claw.qt.cool](https://claw.qt.cool)
