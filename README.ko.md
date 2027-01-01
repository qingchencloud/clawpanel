<p align="center">
  <img src="public/images/logo.png" width="96" alt="ClawPanel">
</p>

<h1 align="center">ClawPanel</h1>

<p align="center">
  AI CLI 및 Agent를 위한 Switch-First 통합 제어 센터 · 로컬 스마트 라우터 · 전 주기 운영 콘솔
</p>

<p align="center">
  <a href="README.md">🇨🇳 中文</a> | <a href="README.en.md">🇺🇸 English</a> | <a href="README.zh-TW.md">🇹🇼 繁體中文</a> | <a href="README.ja.md">🇯🇵 日本語</a> | <strong>🇰🇷 한국어</strong> | <a href="README.vi.md">🇻🇳 Tiếng Việt</a> | <a href="README.es.md">🇪🇸 Español</a> | <a href="README.pt.md">🇧🇷 Português</a> | <a href="README.ru.md">🇷🇺 Русский</a> | <a href="README.fr.md">🇫🇷 Français</a> | <a href="README.de.md">🇩🇪 Deutsch</a>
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

**ClawPanel v1.0**은 AI Coding CLI, IDE 및 Agent를 위한 **Switch-First 통합 제어 센터, 로컬 스마트 라우터 및 전 주기 운영 콘솔**입니다. **28개의 주요 AI 도구**와 **5개의 심층 관리 엔진**([OpenClaw](https://github.com/1186258278/OpenClawChineseTranslation), [Hermes Agent](https://github.com/nousresearch/hermes-agent), [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness), [OpenCode](https://github.com/anomalyco/opencode), 실험 버전 [Pi](https://github.com/earendil-works/pi))을 한 곳에서 관리하며, 데스크톱(Rust + Tauri v2)과 헤드리스 Web(Node.js) 간 **84/84 명령 완전 일치**를 제공합니다.

> 🌐 **웹사이트**: [claw.qt.cool](https://claw.qt.cool/) | 📦 **다운로드**: [공식 다운로드 센터](https://claw.qt.cool/download) | 📚 **문서**: [문서 인덱스](docs/index.md) | 예비: [GitHub Releases](https://github.com/qingchencloud/clawpanel/releases/latest)

## ✨ v1.0 핵심 기능

- **🧭 AI 워크벤치 (28개 주요 AI CLI / IDE / Agent)** — Claude Code, Codex CLI, ChatGPT Desktop, Antigravity, Gemini CLI, Grok Build(구 Cursor), Devin Desktop(구 Windsurf), Kimi Code, Qwen Code, MiniMax Code, GitHub Copilot CLI, Qoder CLI, Aider, AWS Kiro, Cline, Roo Code, XinTian Claw 및 5개 관리 엔진을 통합 관리. 설치됨/미설치 필터, 고정 및 드래그 정렬, 원클릭 설치/업그레이드/재설치/제거와 실시간 진행률 및 스트리밍 로그 지원.
- **⚡ 로컬 스마트 라우터 & 모델 채널** — 4개 프로토콜(Anthropic Messages / OpenAI Completions / OpenAI Responses / Google Gemini) 전 구간 SSE 상호 변환, 요청 보정, 3상태 서킷 브레이커 자동 장애 조치(Failover). 내장 채널은 ClawPanel 공식 채널(`claw.qt.cool` API 키 없이 원클릭 로그인)만 제공하며 모든 서드파티·로컬 모델 자유 연동.
- **🧩 공유 자산 & 원자적 롤백** — 크로스 툴 MCP 서버 매트릭스, 도구별 글로벌 Prompts 워크벤치, Skills 허브(로컬 탐지/GitHub/ZIP 가져오기/다중 도구 배포), 매 쓰기 전 자동 SHA-256 스냅샷 및 바이트 단위 롤백.
- **📊 트래픽·비용 대시보드 & 전체 화면 세션 브라우저** — 다기간 KPI 및 캐시 적중률, USD/CNY 즉시 환산, 도구/모델/채널별 순위, 사용자 지정 단가표, 그리고 다중 도구 기록 세션 통합 검색·Markdown 렌더링·터미널 원클릭 재개.
- **🎨 8종 공식 스튜디오 테마 & 4종 레이아웃 시스템** — XinTian Claw 디자인 언어 기반 8종 테마(Warm Paper Ink, Minimal Precision, Pure Native 플로팅 아일랜드, Midnight Command, Forest Pine, Swiss Poster 상단 내비게이션, Star Workshop, Warm Coffee 미니멀 Dock) 및 `.clawtheme.json` 가져오기/내보내기.
- **🖥️ 크로스 플랫폼 듀얼 런타임 (제로 드리프트)** — 데스크톱(Rust + Tauri v2, 트레이 핫 스위치 + 경량 모드)과 헤드리스 Web(Node.js + `node:sqlite`, Linux 서버 / ARM64 / Docker)이 84/84 명령 계약과 SQLite WAL DB를 공유.

### 🌐 공식 웹사이트 계정과 공식 모델

[claw.qt.cool](https://claw.qt.cool)은 ClawPanel의 공식 웹사이트입니다. 웹사이트 계정을 연결하면 내장 어시스턴트와 각 엔진에서 **공식 모델**을 별도의 API 키 없이 사용할 수 있습니다. 크레딧, 사용 기록, 초대 보상은 웹사이트에서 관리됩니다. 자체 키와 로컬 설정은 그대로 독립적으로 유지되며 언제든 전환할 수 있고, 로그인을 건너뛰고 자체 키를 계속 사용할 수도 있습니다.

### 🔥 개발 보드 / 임베디드 디바이스 지원

- **Orange Pi / Raspberry Pi / RK3588** — `npm run serve`로 실행
- **Docker ARM64** — `docker run ghcr.io/qingchencloud/openclaw:latest`
- **Armbian / Debian / Ubuntu Server** — 아키텍처 자동 감지
- Rust / Tauri / GUI가 필요하지 않습니다. 기본 Web은 **Node.js 18+**, 전체 엔진 검증에는 Node.js 24.16.0+ (24.x)를 권장하며 OpenClaw는 설치된 버전의 `engines.node` 요구사항으로 검사합니다.

## 🖼️ v1.0.0 인터페이스 미리보기

<p align="center">
  <a href="docs/v1-apps-paper.png"><img src="docs/v1-apps-paper.png" width="880" alt="AI 워크벤치 · 온윤지묵 (기본 라이트 테마)"></a>
</p>
<p align="center"><strong>AI 워크벤치 · 온윤지묵 (기본 라이트 테마)</strong> — <sub>28개 주요 AI 도구와 5개 관리형 엔진을 통합 관리하며 로컬 스마트 라우터 상태와 이중 필터를 제공합니다.</sub></p>

<table>
  <tr>
    <td width="50%" align="center">
      <a href="docs/v1-apps-dark.png"><img src="docs/v1-apps-dark.png" alt="AI 워크벤치 · 극간정밀 (다크 + 설정 드로어)"></a><br>
      <strong>AI 워크벤치 · 극간정밀 (다크 + 설정 드로어)</strong><br>
      <sub>다크 테마에서 우측 설정 드로어를 열어 라우팅 모드, 프로바이더 풀, 티어별 모델을 간편하게 전환합니다.</sub>
    </td>
    <td width="50%" align="center">
      <a href="docs/v1-router.png"><img src="docs/v1-router.png" alt="로컬 스마트 라우터 & 모델 채널 풀"></a><br>
      <strong>로컬 스마트 라우터 & 모델 채널 풀</strong><br>
      <sub>4개 프로토콜 SSE 변환 상태, ClawPanel 공식 채널, 서드파티 및 로컬 모델 지연 시간과 잔액을 한눈에 확인합니다.</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <a href="docs/v1-assets-prompts.png"><img src="docs/v1-assets-prompts.png" alt="공유 자산 · 글로벌 Prompts 워크벤치"></a><br>
      <strong>공유 자산 · 글로벌 Prompts 워크벤치</strong><br>
      <sub>공식 아이콘 상단 바에서 도구를 선택하고 규칙 파일 상태 확인 및 원클릭 프리셋 동기화를 수행합니다.</sub>
    </td>
    <td width="50%" align="center">
      <a href="docs/v1-activity.png"><img src="docs/v1-activity.png" alt="트래픽 및 비용 대시보드 (Usage Observatory)"></a><br>
      <strong>트래픽 및 비용 대시보드 (Usage Observatory)</strong><br>
      <sub>핵심 KPI 5종, 캐시 적중률, 14일 추이 차트와 도구·모델·채널별 3열 상세 분석을 제공합니다.</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <a href="docs/v1-sessions.png"><img src="docs/v1-sessions.png" alt="전체 화면 세션 탐색기"></a><br>
      <strong>전체 화면 세션 탐색기</strong><br>
      <sub>공식 아이콘 필터, 전체 높이 Markdown 대화 뷰어, 원클릭 터미널 세션 재개를 지원합니다.</sub>
    </td>
    <td width="50%" align="center">
      <a href="docs/v1-themes.png"><img src="docs/v1-themes.png" alt="8종 공식 테마 & 4종 레이아웃"></a><br>
      <strong>8종 공식 테마 & 4종 레이아웃</strong><br>
      <sub>2단 설정 워크벤치에서 8개 미니어처 테마 프리뷰와 `.clawtheme.json` 가져오기/내보내기를 지원합니다.</sub>
    </td>
  </tr>
</table>

## 커뮤니티

AI Agent에 열정적인 개발자와 사용자 커뮤니티 — 함께하세요!

<p align="center">
  <a href="https://discord.gg/U9AttmsNHh"><strong>Discord</strong></a>
  &nbsp;·&nbsp;
  <a href="https://t.me/clawpanel"><strong>Telegram</strong></a>
  &nbsp;·&nbsp;
  <a href="https://github.com/qingchencloud/clawpanel/discussions"><strong>Discussions</strong></a>
  &nbsp;·&nbsp;
  <a href="https://github.com/qingchencloud/clawpanel/issues/new"><strong>Issue 보고</strong></a>
</p>

## 🧩 심층 관리 엔진 워크벤치

AI 워크벤치에서 각 관리 엔진 카드를 클릭하면 전용 관리 화면으로 전환됩니다:

- **🤖 AI 어시스턴트 (신규)** — 내장 AI 어시스턴트, 4가지 모드 + 8개 도구 + 대화형 Q&A
- **🧩 멀티엔진 아키텍처** — OpenClaw, Hermes Agent, DeepSeek Harness, OpenCode 및 실험 버전 Pi를 지원하며 자유롭게 전환하고 독립적으로 관리
- **🤖 Hermes Agent 채팅** — 내장 Hermes Agent 채팅 인터페이스, 도구 호출 시각화, 파일 시스템 액세스 토글, SSE 스트리밍
- **🖼️ 이미지 인식** — 스크린샷 붙여넣기 또는 이미지 드래그로 AI 자동 분석
- **대시보드** — 시스템 개요, 실시간 서비스 모니터링, 빠른 작업
- **서비스 관리** — OpenClaw / Hermes Gateway 시작/중지, 버전 감지 및 원클릭 업그레이드
- **모델 설정** — 멀티 프로바이더 관리, 배치 연결 테스트, 드래그 정렬, 자동 저장
- **게이트웨이 설정** — 포트, 접근 범위, 인증 Token, Tailscale
- **메시징 채널** — Telegram, Discord, 飞书, DingTalk, QQ 통합 관리
- **통신 및 자동화** — 메시지 설정, 브로드캐스트, Webhook, 실행 승인
- **사용량 분석** — Token 사용량, API 비용, 모델/프로바이더 순위
- **Agent 관리** — Agent CRUD, 아이덴티티 편집, 워크스페이스 관리
- **채팅** — 스트리밍, Markdown 렌더링, 세션 관리
- **예약 작업** — Cron 기반 예약 실행, 멀티 채널 배달
- **로그 뷰어** — 멀티 소스 실시간 로그 및 키워드 검색
- **메모리 관리** — 메모리 파일 보기/편집, ZIP 내보내기, Agent 전환
- **확장 도구** — cftunnel 터널 관리, ClawApp 상태 모니터링
- **정보** — 버전 정보, 커뮤니티 링크, 관련 프로젝트

## 다운로드 및 설치

[공식 다운로드 센터](https://claw.qt.cool/download)에서 최신 버전을 받으세요. GitHub Releases는 예비 다운로드 경로입니다:

| 플랫폼 | 설치 파일 |
|--------|----------|
| **Windows** | `.exe` 설치 프로그램 (권장) 또는 `.msi` |
| **macOS Apple Silicon** | `.dmg` (aarch64) |
| **macOS Intel** | `.dmg` (x64) |
| **Linux** | `.AppImage` / `.deb` / `.rpm` |

### Linux 서버 (Web 버전)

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

## 빠른 시작

1. **초기 설정** — 첫 실행 시 Node.js, Git, OpenClaw 자동 감지. 미설치 시 원클릭 설치
2. **모델 설정** — AI 프로바이더 (DeepSeek, OpenAI, Ollama 등) 추가 및 연결 테스트
3. **Gateway 시작** — 서비스 관리에서 「시작」 클릭. 녹색 상태 = 준비 완료
4. **채팅 시작** — 실시간 채팅에서 모델 선택 후 대화 시작

## 🤖 AI 어시스턴트 하이라이트

시스템을 **직접 조작**할 수 있는 AI 어시스턴트 — 진단, 수정, PR 제출까지.

### 4가지 모드

| 모드 | 도구 | 파일 쓰기 | 확인 | 용도 |
|------|------|----------|------|------|
| **채팅** 💬 | ❌ | ❌ | — | 순수 Q&A |
| **계획** 📋 | ✅ | ❌ | ✅ | 설정/로그 읽기, 계획 출력 |
| **실행** ⚡ | ✅ | ✅ | ✅ | 일반 작업, 위험 작업은 확인 필요 |
| **무제한** ∞ | ✅ | ✅ | ❌ | 완전 자동 |

## 기술 아키텍처

| 계층 | 기술 | 설명 |
|------|------|------|
| 프론트엔드 | Vanilla JS + Vite 6 | 제로 프레임워크, 경량 |
| 데스크톱 백엔드 | Rust + Tauri v2 + axum + rusqlite | 네이티브 성능, 트레이 핫 스위치, 4프로토콜 라우터 |
| Web 백엔드 | Node.js Headless + `node:sqlite` | GUI 불필요, 84/84 명령 동등성 (Linux / ARM64 / Docker) |
| 테마 & 레이아웃 | Pure CSS (CSS Variables) + `claw-ui-pack-v1` | 8종 공식 테마 + 4종 레이아웃, `.clawtheme.json` 지원 |

## 소스에서 빌드

```bash
git clone https://github.com/qingchencloud/clawpanel.git
cd clawpanel && npm install

# 데스크톱 (Rust + Tauri v2 필요)
npm run tauri dev        # 개발
npm run tauri build      # 프로덕션

# Web만 (Rust 불필요)
npm run dev              # 핫 리로드 개발
npm run build && npm run serve  # 프로덕션
```

## 관련 프로젝트

| 프로젝트 | 설명 |
|---------|------|
| [OpenClaw](https://github.com/1186258278/OpenClawChineseTranslation) | AI Agent 프레임워크 |
| [ClawApp](https://github.com/qingchencloud/clawapp) | 크로스 플랫폼 모바일 채팅 |
| [cftunnel](https://github.com/qingchencloud/cftunnel) | Cloudflare Tunnel 도구 |

## 기여

Issue와 Pull Request를 환영합니다. [CONTRIBUTING.md](CONTRIBUTING.md)를 참조하세요.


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

## 라이선스

[AGPL-3.0](LICENSE) 라이선스. 상용 사용은 상용 라이선스 문의 바랍니다.

© 2026 QingchenCloud | [claw.qt.cool](https://claw.qt.cool)
