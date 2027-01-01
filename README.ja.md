<p align="center">
  <img src="public/images/logo.png" width="96" alt="ClawPanel">
</p>

<h1 align="center">ClawPanel</h1>

<p align="center">
  AI CLI・Agent 向け Switch-First 統合コントロールセンター · ローカルスマートルーター · ライフサイクル管理台
</p>

<p align="center">
  <a href="README.md">🇨🇳 中文</a> | <a href="README.en.md">🇺🇸 English</a> | <a href="README.zh-TW.md">🇹🇼 繁體中文</a> | <strong>🇯🇵 日本語</strong> | <a href="README.ko.md">🇰🇷 한국어</a> | <a href="README.vi.md">🇻🇳 Tiếng Việt</a> | <a href="README.es.md">🇪🇸 Español</a> | <a href="README.pt.md">🇧🇷 Português</a> | <a href="README.ru.md">🇷🇺 Русский</a> | <a href="README.fr.md">🇫🇷 Français</a> | <a href="README.de.md">🇩🇪 Deutsch</a>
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

**ClawPanel v1.0** は、AI Coding CLI・IDE・Agent のための **Switch-First 統合コントロールセンター＆ローカルスマートルーター**です。**28 種類の主要 AI ツール**と **5 つの管理対象エンジン**（[OpenClaw](https://github.com/1186258278/OpenClawChineseTranslation)、[Hermes Agent](https://github.com/nousresearch/hermes-agent)、[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)、[OpenCode](https://github.com/anomalyco/opencode)、実験版 [Pi](https://github.com/earendil-works/pi)）を一元管理し、デスクトップ版（Rust + Tauri v2）と Web 版（Node.js Headless）で **84/84 コマンド完全互換**を実現します。

> 🌐 **ウェブサイト**: [claw.qt.cool](https://claw.qt.cool/) | 📦 **ダウンロード**: [公式ダウンロードセンター](https://claw.qt.cool/download) | 📚 **ドキュメント**: [ドキュメント一覧](docs/index.md) | 予備: [GitHub Releases](https://github.com/qingchencloud/clawpanel/releases/latest)

## ✨ v1.0 の主な機能

- **🧭 AI ワークベンチ（28 種類の主要 AI CLI / IDE / Agent）** — Claude Code、Codex CLI、ChatGPT Desktop、Antigravity、Gemini CLI、Grok Build（旧 Cursor）、Devin Desktop（旧 Windsurf）、Kimi Code、Qwen Code、MiniMax Code、GitHub Copilot CLI、Qoder CLI、Aider、AWS Kiro、Cline、Roo Code、XinTian Claw、および 5 つの管理対象エンジンを一元管理。インストール済み絞り込み、ピン留め・ドラッグ並び替え、ワンクリックのインストール／アップグレード／再インストール／アンインストール、リアルタイム進捗とストリーミングログに対応。
- **⚡ ローカルスマートルーター＆モデルチャネル** — 4 プロトコル（Anthropic Messages / OpenAI Completions / OpenAI Responses / Google Gemini）間のフルストリーミング SSE 変換、リクエスト補正、3 状態サーキットブレーカーによる自動フェイルオーバー。ビルトインは ClawPanel 公式チャネル（`claw.qt.cool` ワンクリック連携、API キー不要）のみで、あらゆるサードパーティ／ローカルモデルに自由接続。
- **🧩 共有アセット＆アトミックロールバック** — クロスツール MCP サーバーマトリクス、ツール別グローバル Prompts ワークベンチ、Skills ハブ（ローカル検出・GitHub・ZIP 取り込み・マルチツール配布）、書き込み前の自動 SHA-256 スナップショットとバイト単位のロールバック。
- **📊 利用量・コストダッシュボード＆フルスクリーンセッションブラウザ** — 複数期間 KPI とキャッシュヒット率、USD/CNY 即時換算、ツール／モデル／チャネル別ランキング、カスタム単価表。複数ツールの履歴セッションを Markdown 表示で横断検索し、端末でワンクリック再開。
- **🎨 8 種類の公式スタジオテーマ＆4 種類のレイアウト** — XinTian Claw デザイン言語に基づく 8 テーマ（Warm Paper Ink、Minimal Precision、Pure Native フローティングアイランド、Midnight Command、Forest Pine、Swiss Poster トップバー、Star Workshop、Warm Coffee コンパクト Dock）と `.clawtheme.json` インポート／エクスポート対応。
- **🖥️ クロスプラットフォーム・デュアルランタイム（ゼロドリフト）** — デスクトップ版（Rust + Tauri v2、トレイ即時切替＋軽量モード）とヘッドレス Web 版（Node.js + `node:sqlite`、Linux サーバー / ARM64 / Docker 対応）が 84/84 コマンド契約と SQLite WAL DB を共有。

### 🌐 公式サイトアカウントと公式モデル

[claw.qt.cool](https://claw.qt.cool) は ClawPanel の公式サイトです。公式サイトのアカウントを接続すると、内蔵アシスタントと各エンジンで**公式モデル**をそのまま利用でき、API キーを用意する必要はありません。クレジット、利用履歴、招待報酬は公式サイトで管理されます。独自のキーとローカル設定は独立したままで、いつでも切り替えられます。ログインを省略して独自キーを使い続けることもできます。

### 🔥 開発ボード / 組み込みデバイスサポート

- **Orange Pi / Raspberry Pi / RK3588** — `npm run serve` で実行
- **Docker ARM64** — `docker run ghcr.io/qingchencloud/openclaw:latest`
- **Armbian / Debian / Ubuntu Server** — アーキテクチャ自動検出
- Rust / Tauri / GUI は不要です。基本 Web 版は **Node.js 18+**、全エンジンの検証には Node.js 24.16.0+（24.x）を推奨します。OpenClaw はインストール済み版の `engines.node` 要件で検証されます。

## 🖼️ v1.0.0 インターフェース一覧

<p align="center">
  <a href="docs/v1-apps-paper.png"><img src="docs/v1-apps-paper.png" width="880" alt="AI ワークベンチ · 温潤紙墨（デフォルトライト）"></a>
</p>
<p align="center"><strong>AI ワークベンチ · 温潤紙墨（デフォルトライト）</strong> — <sub>28 種の主要 AI ツールと 5 大マネージドエンジンを統合管理。ローカルルーター稼働状況と二軸フィルタを一画面に集約。</sub></p>

<table>
  <tr>
    <td width="50%" align="center">
      <a href="docs/v1-apps-dark.png"><img src="docs/v1-apps-dark.png" alt="AI ワークベンチ · 極簡精密（ダーク + 設定ドロワー）"></a><br>
      <strong>AI ワークベンチ · 極簡精密（ダーク + 設定ドロワー）</strong><br>
      <sub>ダークテーマで右側の詳細設定ドロワーを開き、ルーティング方式・プロバイダー・モデルを即座に切替。</sub>
    </td>
    <td width="50%" align="center">
      <a href="docs/v1-router.png"><img src="docs/v1-router.png" alt="ローカルスマートルーター & プロバイダープール"></a><br>
      <strong>ローカルスマートルーター & プロバイダープール</strong><br>
      <sub>4 プロトコル SSE 変換状態、ClawPanel 公式チャネル、各プロバイダーのレイテンシと残高を一目で確認。</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <a href="docs/v1-assets-prompts.png"><img src="docs/v1-assets-prompts.png" alt="共有アセット · グローバル Prompts ワークベンチ"></a><br>
      <strong>共有アセット · グローバル Prompts ワークベンチ</strong><br>
      <sub>公式アイコン付きツールバーで対象ツールを切替え、実ファイル状態の確認とワンクリック適用に対応。</sub>
    </td>
    <td width="50%" align="center">
      <a href="docs/v1-activity.png"><img src="docs/v1-activity.png" alt="トラフィック & コスト分析（Usage Observatory）"></a><br>
      <strong>トラフィック & コスト分析（Usage Observatory）</strong><br>
      <sub>5 つの主要 KPI、キャッシュヒット率、14 日間トレンドグラフ、ツール・モデル・プロバイダー別内訳を可視化。</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <a href="docs/v1-sessions.png"><img src="docs/v1-sessions.png" alt="全画面セッションエクスプローラー"></a><br>
      <strong>全画面セッションエクスプローラー</strong><br>
      <sub>複数 AI ツールの履歴を横断検索し、Markdown レンダリング閲覧から端末でのワンクリック再開まで完結。</sub>
    </td>
    <td width="50%" align="center">
      <a href="docs/v1-themes.png"><img src="docs/v1-themes.png" alt="8 種の公式テーマ & 4 レイアウト"></a><br>
      <strong>8 種の公式テーマ & 4 レイアウト</strong><br>
      <sub>2 カラム設定画面に 8 種のミニチュアテーマカードを一覧表示し、`.clawtheme.json` の入出力に対応。</sub>
    </td>
  </tr>
</table>

## コミュニティ

AI Agent に情熱を持つ開発者とユーザーのコミュニティ — ぜひご参加ください！

<p align="center">
  <a href="https://discord.gg/U9AttmsNHh"><strong>Discord</strong></a>
  &nbsp;·&nbsp;
  <a href="https://t.me/clawpanel"><strong>Telegram</strong></a>
  &nbsp;·&nbsp;
  <a href="https://github.com/qingchencloud/clawpanel/discussions"><strong>Discussions</strong></a>
  &nbsp;·&nbsp;
  <a href="https://github.com/qingchencloud/clawpanel/issues/new"><strong>Issue を報告</strong></a>
</p>

## 🧩 マネージドエンジン詳細ワークベンチ

ワークベンチから各エンジンカードをクリックすると専用管理画面へ切り替えられます：

- **🤖 AI アシスタント（新機能）** — 内蔵 AI アシスタント、4 モード + 8 ツール + インタラクティブ Q&A
- **🧩 マルチエンジンアーキテクチャ** — OpenClaw、Hermes Agent、DeepSeek Harness、OpenCode、実験版 Pi に対応し、自由に切り替えて個別に管理できます
- **🤖 Hermes Agent チャット** — 内蔵 Hermes Agent チャットインターフェース、ツール呼び出しの可視化、ファイルアクセス切り替え、SSE ストリーミング
- **🖼️ 画像認識** — スクリーンショットの貼り付けや画像のドラッグで AI が自動分析
- **ダッシュボード** — システム概要、リアルタイムサービス監視、クイックアクション
- **サービス管理** — OpenClaw / Hermes Gateway の起動/停止、バージョン検出とワンクリックアップグレード
- **モデル設定** — マルチプロバイダー管理、バッチ接続テスト、ドラッグ並び替え、自動保存
- **ゲートウェイ設定** — ポート、アクセス範囲、認証 Token、Tailscale
- **メッセージチャンネル** — Telegram、Discord、飛書、DingTalk、QQ の統合管理
- **通信と自動化** — メッセージ設定、ブロードキャスト、Webhook、実行承認
- **使用状況分析** — Token 使用量、API コスト、モデル/プロバイダーランキング
- **Agent 管理** — Agent の CRUD、アイデンティティ編集、ワークスペース管理
- **チャット** — ストリーミング、Markdown レンダリング、セッション管理
- **定時タスク** — Cron ベースのスケジュール実行、マルチチャンネル配信
- **ログビューア** — マルチソースリアルタイムログとキーワード検索
- **メモリ管理** — メモリファイルの表示/編集、ZIP エクスポート、Agent 切替
- **拡張ツール** — cftunnel トンネル管理、ClawApp ステータス監視
- **バージョン情報** — バージョン、コミュニティリンク、関連プロジェクト

## ダウンロードとインストール

[公式ダウンロードセンター](https://claw.qt.cool/download) から最新版をダウンロードしてください。GitHub Releases は予備のダウンロード先です：

| プラットフォーム | インストーラー |
|-----------------|---------------|
| **Windows** | `.exe` インストーラー（推奨）または `.msi` |
| **macOS Apple Silicon** | `.dmg` (aarch64) |
| **macOS Intel** | `.dmg` (x64) |
| **Linux** | `.AppImage` / `.deb` / `.rpm` |

### Linux サーバー（Web 版）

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

## クイックスタート

1. **初期設定** — 初回起動で Node.js、Git、OpenClaw を自動検出。未インストールならワンクリック
2. **モデル設定** — AI プロバイダー（DeepSeek、OpenAI、Ollama 等）を追加して接続テスト
3. **Gateway 起動** — サービス管理で「起動」をクリック。緑色ステータス = 準備完了
4. **チャット開始** — ライブチャットでモデルを選択して会話開始

## 🤖 AI アシスタントハイライト

システムを**直接操作**できる AI アシスタント — 診断、修復、PR 提出まで。

### 4 つのモード

| モード | ツール | ファイル書込 | 確認 | 用途 |
|--------|--------|-------------|------|------|
| **チャット** 💬 | ❌ | ❌ | — | 純粋な Q&A |
| **計画** 📋 | ✅ | ❌ | ✅ | 設定/ログ読取、計画出力 |
| **実行** ⚡ | ✅ | ✅ | ✅ | 通常作業、危険な操作は確認必要 |
| **無制限** ∞ | ✅ | ✅ | ❌ | 完全自動 |

### 8 つのツール

| ツール | 機能 |
|--------|------|
| `ask_user` | ユーザーへの質問（単一選択/複数選択/テキスト） |
| `get_system_info` | OS、アーキテクチャ、ホームディレクトリ取得 |
| `run_command` | シェルコマンド実行 |
| `read_file` / `write_file` | ファイル読み書き |
| `list_directory` | ディレクトリ閲覧 |
| `list_processes` | プロセス表示 |
| `check_port` | ポート使用状況確認 |

## 技術アーキテクチャ

| レイヤー | 技術 | 説明 |
|---------|------|------|
| フロントエンド | Vanilla JS + Vite 6 | ゼロフレームワーク、軽量 |
| デスクトップバックエンド | Rust + Tauri v2 + axum + rusqlite | ネイティブ性能、トレイ切替、4 プロトコルルーター |
| Web バックエンド | Node.js Headless + `node:sqlite` | GUI 不要、84/84 コマンド互換（Linux / ARM64 / Docker） |
| テーマ＆レイアウト | Pure CSS (CSS Variables) + `claw-ui-pack-v1` | 8 公式テーマ + 4 レイアウト、`.clawtheme.json` 対応 |

## ソースからビルド

```bash
git clone https://github.com/qingchencloud/clawpanel.git
cd clawpanel && npm install

# デスクトップ（Rust + Tauri v2 必要）
npm run tauri dev        # 開発
npm run tauri build      # プロダクション

# Web のみ（Rust 不要）
npm run dev              # ホットリロード開発
npm run build && npm run serve  # プロダクション
```

## 関連プロジェクト

| プロジェクト | 説明 |
|-------------|------|
| [OpenClaw](https://github.com/1186258278/OpenClawChineseTranslation) | AI Agent フレームワーク |
| [ClawApp](https://github.com/qingchencloud/clawapp) | クロスプラットフォームモバイルチャット |
| [cftunnel](https://github.com/qingchencloud/cftunnel) | Cloudflare Tunnel ツール |

## 貢献

Issue と Pull Request を歓迎します。[CONTRIBUTING.md](CONTRIBUTING.md) をご覧ください。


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

## ライセンス

[AGPL-3.0](LICENSE) ライセンス。商用利用については商用ライセンスをお問い合わせください。

© 2026 QingchenCloud | [claw.qt.cool](https://claw.qt.cool)
