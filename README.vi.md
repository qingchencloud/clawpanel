<p align="center">
  <img src="public/images/logo.png" width="96" alt="ClawPanel">
</p>

<h1 align="center">ClawPanel</h1>

<p align="center">
  Trung tâm điều khiển Switch-First & Bộ định tuyến thông minh cục bộ cho AI Coding CLI và Agent
</p>

<p align="center">
  <a href="README.md">🇨🇳 中文</a> | <a href="README.en.md">🇺🇸 English</a> | <a href="README.zh-TW.md">🇹🇼 繁體中文</a> | <a href="README.ja.md">🇯🇵 日本語</a> | <a href="README.ko.md">🇰🇷 한국어</a> | <strong>🇻🇳 Tiếng Việt</strong> | <a href="README.es.md">🇪🇸 Español</a> | <a href="README.pt.md">🇧🇷 Português</a> | <a href="README.ru.md">🇷🇺 Русский</a> | <a href="README.fr.md">🇫🇷 Français</a> | <a href="README.de.md">🇩🇪 Deutsch</a>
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

**ClawPanel v1.0** là **trung tâm điều khiển hợp nhất Switch-First, bộ định tuyến thông minh cục bộ và bảng vận hành vòng đời đầy đủ** cho AI Coding CLI, IDE và Agent. Quản lý thống nhất **28 công cụ AI phổ biến** cùng **5 động cơ quản lý chuyên sâu** ([OpenClaw](https://github.com/1186258278/OpenClawChineseTranslation), [Hermes Agent](https://github.com/nousresearch/hermes-agent), [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness), [OpenCode](https://github.com/anomalyco/opencode), [Pi](https://github.com/earendil-works/pi) thử nghiệm) với **84/84 lệnh đồng nhất tuyệt đối** giữa Desktop (Rust + Tauri v2) và Web Headless (Node.js).

> 🌐 **Website**: [claw.qt.cool](https://claw.qt.cool/) | 📦 **Tải xuống**: [Trung tâm tải xuống chính thức](https://claw.qt.cool/download) | 📚 **Tài liệu**: [Mục lục tài liệu](docs/index.md) | Dự phòng: [GitHub Releases](https://github.com/qingchencloud/clawpanel/releases/latest)

## ✨ Năng lực cốt lõi v1.0

- **🧭 Bàn công cụ AI (28 AI CLI / IDE / Agent phổ biến)** — Quản lý tập trung Claude Code, Codex CLI, ChatGPT Desktop, Antigravity, Gemini CLI, Grok Build (trước là Cursor), Devin Desktop (trước là Windsurf), Kimi Code, Qwen Code, MiniMax Code, GitHub Copilot CLI, Qoder CLI, Aider, AWS Kiro, Cline, Roo Code, XinTian Claw và 5 động cơ quản lý chuyên sâu. Hỗ trợ lọc đã cài/chưa cài, ghim & kéo sắp xếp, cài đặt/nâng cấp/cài lại/gỡ cài đặt một chạm kèm thanh tiến độ và log trực tiếp.
- **⚡ Bộ định tuyến thông minh cục bộ & Kênh mô hình** — Chuyển đổi SSE streaming giữa 4 giao thức (Anthropic Messages / OpenAI Completions / OpenAI Responses / Google Gemini), hiệu chỉnh yêu cầu và chuyển đổi dự phòng (Failover) 3 trạng thái. Chỉ tích hợp sẵn Kênh chính thức ClawPanel (`claw.qt.cool` đăng nhập một chạm không cần API key), mở hoàn toàn cho mọi nhà cung cấp bên thứ ba hoặc mô hình cục bộ.
- **🧩 Tài nguyên dùng chung & Khôi phục nguyên tử** — Ma trận máy chủ MCP đa công cụ, bàn làm việc Global Prompts theo từng công cụ, kho trung tâm Skills (quét cục bộ / GitHub / nhập ZIP / phân phối đa công cụ), cùng ảnh chụp nhanh SHA-256 tự động trước mỗi lần ghi để khôi phục từng byte.
- **📊 Bảng phân tích lưu lượng & Trình duyệt phiên toàn màn hình** — KPI đa khung thời gian và tỷ lệ trúng cache, quy đổi USD/CNY tức thì, xếp hạng theo công cụ/mô hình/kênh, bảng đơn giá tùy chỉnh; tìm kiếm thống nhất lịch sử phiên nhiều công cụ, hiển thị Markdown và tiếp tục ngay trong terminal.
- **🎨 8 giao diện Studio chính thức & 4 hệ thống bố cục** — Kế thừa ngôn ngữ thiết kế XinTian Claw với 8 giao diện (Warm Paper Ink, Minimal Precision, Pure Native Floating Island, Midnight Command, Forest Pine, Swiss Poster Top Bar, Star Workshop, Warm Coffee Compact Dock) và hỗ trợ nhập/xuất `.clawtheme.json`.
- **🖥️ Hai môi trường chạy đa nền tảng (Không sai lệch)** — Desktop (Rust + Tauri v2, chuyển kênh nhanh từ khay hệ thống + chế độ gọn nhẹ) và Web Headless (Node.js + `node:sqlite` cho Linux Server / ARM64 / Docker) dùng chung hợp đồng 84/84 lệnh và SQLite WAL.

### 🌐 Tài khoản website và mô hình chính thức

[claw.qt.cool](https://claw.qt.cool) là website chính thức của ClawPanel. Khi kết nối tài khoản website, bạn có thể dùng **mô hình chính thức** trong trợ lý tích hợp và từng engine mà không cần API key riêng. Điểm, lịch sử sử dụng và phần thưởng giới thiệu được quản lý trên website. Khóa riêng và cấu hình cục bộ vẫn độc lập và có thể chuyển đổi bất cứ lúc nào; bạn cũng có thể bỏ qua đăng nhập và tiếp tục dùng khóa riêng.

### 🔥 Hỗ trợ Bo mạch phát triển / Thiết bị nhúng

- **Orange Pi / Raspberry Pi / RK3588** — `npm run serve` để chạy
- **Docker ARM64** — `docker run ghcr.io/qingchencloud/openclaw:latest`
- **Armbian / Debian / Ubuntu Server** — Tự động phát hiện kiến trúc
- Không cần Rust / Tauri / GUI. Web cơ bản cần **Node.js 18+**; để kiểm tra đầy đủ các engine nên dùng Node.js 24.16.0+ (24.x). OpenClaw được kiểm tra theo yêu cầu `engines.node` của phiên bản đã cài.

## 🖼️ Giao diện v1.0.0

<p align="center">
  <a href="docs/v1-apps-paper.png"><img src="docs/v1-apps-paper.png" width="880" alt="Bàn làm việc AI · Giấy Mực Ấm (Chế độ sáng mặc định)"></a>
</p>
<p align="center"><strong>Bàn làm việc AI · Giấy Mực Ấm (Chế độ sáng mặc định)</strong> — <sub>Quản lý tập trung 28 công cụ AI và 5 engine chuyên sâu cùng thanh trạng thái bộ định tuyến cục bộ và bộ lọc hai chiều.</sub></p>

<table>
  <tr>
    <td width="50%" align="center">
      <a href="docs/v1-apps-dark.png"><img src="docs/v1-apps-dark.png" alt="Bàn làm việc AI · Tối giản chính xác (Tối + Ngăn cấu hình)"></a><br>
      <strong>Bàn làm việc AI · Tối giản chính xác (Tối + Ngăn cấu hình)</strong><br>
      <sub>Ngăn cấu hình bên phải trong giao diện tối để chọn chế độ định tuyến, nhà cung cấp và mô hình theo tầng.</sub>
    </td>
    <td width="50%" align="center">
      <a href="docs/v1-router.png"><img src="docs/v1-router.png" alt="Bộ định tuyến cục bộ & Nhóm kênh mô hình"></a><br>
      <strong>Bộ định tuyến cục bộ & Nhóm kênh mô hình</strong><br>
      <sub>Trạng thái proxy SSE 4 giao thức, Kênh chính thức ClawPanel cùng độ trễ và số dư của từng nhà cung cấp.</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <a href="docs/v1-assets-prompts.png"><img src="docs/v1-assets-prompts.png" alt="Tài nguyên dùng chung · Bàn làm việc Prompts toàn cục"></a><br>
      <strong>Tài nguyên dùng chung · Bàn làm việc Prompts toàn cục</strong><br>
      <sub>Thanh chọn công cụ với biểu tượng chính thức, trạng thái tệp quy tắc cục bộ và bật preset chỉ với một cú nhấp.</sub>
    </td>
    <td width="50%" align="center">
      <a href="docs/v1-activity.png"><img src="docs/v1-activity.png" alt="Bảng điều khiển lưu lượng & chi phí"></a><br>
      <strong>Bảng điều khiển lưu lượng & chi phí</strong><br>
      <sub>5 thẻ KPI cốt lõi, tỷ lệ trúng cache, biểu đồ xu hướng 14 ngày và phân tích 3 cột theo Công cụ / Mô hình / Kênh.</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <a href="docs/v1-sessions.png"><img src="docs/v1-sessions.png" alt="Trình duyệt phiên làm việc toàn màn hình"></a><br>
      <strong>Trình duyệt phiên làm việc toàn màn hình</strong><br>
      <sub>Lọc phiên theo ứng dụng, hiển thị hội thoại Markdown sắc nét và khôi phục ngay trong terminal.</sub>
    </td>
    <td width="50%" align="center">
      <a href="docs/v1-themes.png"><img src="docs/v1-themes.png" alt="8 bộ giao diện chính thức & 4 bố cục"></a><br>
      <strong>8 bộ giao diện chính thức & 4 bố cục</strong><br>
      <sub>Màn hình cài đặt 2 cột hiển thị 8 thẻ xem trước giao diện cùng tính năng nhập/xuất `.clawtheme.json`.</sub>
    </td>
  </tr>
</table>

## Cộng đồng

Cộng đồng các nhà phát triển và người dùng đam mê AI Agent — hãy tham gia!

<p align="center">
  <a href="https://discord.gg/U9AttmsNHh"><strong>Discord</strong></a>
  &nbsp;·&nbsp;
  <a href="https://t.me/clawpanel"><strong>Telegram</strong></a>
  &nbsp;·&nbsp;
  <a href="https://github.com/qingchencloud/clawpanel/discussions"><strong>Discussions</strong></a>
  &nbsp;·&nbsp;
  <a href="https://github.com/qingchencloud/clawpanel/issues/new"><strong>Báo cáo Issue</strong></a>
</p>

## 🧩 Không gian quản lý chuyên sâu cho các Engine

Nhấp vào thẻ động cơ bất kỳ trong Bàn công cụ AI để mở bảng điều khiển chuyên sâu:

- **🤖 Trợ lý AI (Mới)** — Trợ lý AI tích hợp, 4 chế độ + 8 công cụ + hỏi đáp tương tác
- **🧩 Kiến trúc đa động cơ** — Hỗ trợ OpenClaw, Hermes Agent, DeepSeek Harness, OpenCode và Pi thử nghiệm, chuyển đổi tự do và quản lý độc lập
- **🤖 Hermes Agent Chat** — Giao diện chat Hermes Agent tích hợp, hiển thị công cụ, chuyển đổi truy cập tệp, SSE streaming
- **🖼️ Nhận dạng hình ảnh** — Dán ảnh chụp màn hình hoặc kéo thả hình ảnh, AI tự động phân tích
- **Bảng điều khiển** — Tổng quan hệ thống, giám sát dịch vụ thời gian thực
- **Quản lý dịch vụ** — Khởi động/dừng OpenClaw / Hermes Gateway, phát hiện phiên bản & nâng cấp
- **Cấu hình mô hình** — Quản lý nhiều nhà cung cấp, kiểm tra kết nối hàng loạt, kéo sắp xếp
- **Cấu hình Gateway** — Cổng, phạm vi truy cập, Token xác thực, Tailscale
- **Kênh nhắn tin** — Quản lý thống nhất Telegram, Discord, Feishu, DingTalk, QQ
- **Truyền thông & Tự động hóa** — Cài đặt tin nhắn, phát sóng, Webhook, phê duyệt
- **Phân tích sử dụng** — Sử dụng Token, chi phí API, xếp hạng mô hình/nhà cung cấp
- **Quản lý Agent** — CRUD Agent, chỉnh sửa danh tính, quản lý workspace
- **Trò chuyện** — Streaming, hiển thị Markdown, quản lý phiên
- **Tác vụ định kỳ** — Thực thi theo lịch Cron, gửi đa kênh
- **Xem nhật ký** — Nhật ký thời gian thực đa nguồn và tìm kiếm
- **Quản lý bộ nhớ** — Xem/sửa tệp bộ nhớ, xuất ZIP, chuyển Agent
- **Công cụ mở rộng** — Quản lý tunnel cftunnel, giám sát ClawApp
- **Giới thiệu** — Thông tin phiên bản, liên kết cộng đồng, dự án liên quan

## Tải xuống & Cài đặt

Truy cập [trung tâm tải xuống chính thức](https://claw.qt.cool/download) để tải phiên bản mới nhất. GitHub Releases vẫn là đường dẫn dự phòng:

| Nền tảng | Trình cài đặt |
|----------|--------------|
| **Windows** | `.exe` (khuyến nghị) hoặc `.msi` |
| **macOS Apple Silicon** | `.dmg` (aarch64) |
| **macOS Intel** | `.dmg` (x64) |
| **Linux** | `.AppImage` / `.deb` / `.rpm` |

### Linux Server (Phiên bản Web)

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

## Bắt đầu nhanh

1. **Thiết lập ban đầu** — Lần chạy đầu tự động phát hiện Node.js, Git, OpenClaw. Cài đặt một cú nhấp nếu thiếu
2. **Cấu hình mô hình** — Thêm nhà cung cấp AI (DeepSeek, OpenAI, Ollama, v.v.) và kiểm tra kết nối
3. **Khởi động Gateway** — Vào Quản lý dịch vụ, nhấp "Khởi động". Trạng thái xanh = sẵn sàng
4. **Bắt đầu trò chuyện** — Vào Chat trực tiếp, chọn mô hình và bắt đầu cuộc trò chuyện

## Kiến trúc kỹ thuật

| Lớp | Công nghệ | Mô tả |
|-----|-----------|-------|
| Frontend | Vanilla JS + Vite 6 | Không framework, nhẹ |
| Backend Desktop | Rust + Tauri v2 + axum + rusqlite | Hiệu năng native, chuyển nhanh khay hệ thống, router 4 giao thức |
| Backend Web | Node.js Headless + `node:sqlite` | Không cần GUI, đồng nhất 84/84 lệnh (Linux / ARM64 / Docker) |
| Giao diện & Bố cục | Pure CSS (CSS Variables) + `claw-ui-pack-v1` | 8 giao diện chính thức + 4 bố cục, hỗ trợ `.clawtheme.json` |

## Build từ mã nguồn

```bash
git clone https://github.com/qingchencloud/clawpanel.git
cd clawpanel && npm install

# Desktop (cần Rust + Tauri v2)
npm run tauri dev        # Phát triển
npm run tauri build      # Production

# Chỉ Web (không cần Rust)
npm run dev              # Hot reload
npm run build && npm run serve  # Production
```

## Dự án liên quan

| Dự án | Mô tả |
|-------|-------|
| [OpenClaw](https://github.com/1186258278/OpenClawChineseTranslation) | Framework AI Agent |
| [ClawApp](https://github.com/qingchencloud/clawapp) | Ứng dụng chat di động đa nền tảng |
| [cftunnel](https://github.com/qingchencloud/cftunnel) | Công cụ Cloudflare Tunnel |

## Đóng góp

Chào đón Issue và Pull Request. Xem [CONTRIBUTING.md](CONTRIBUTING.md).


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

## Giấy phép

[AGPL-3.0](LICENSE). Liên hệ để được cấp phép thương mại.

© 2026 QingchenCloud | [claw.qt.cool](https://claw.qt.cool)
