<p align="center">
  <img src="public/images/logo.png" width="96" alt="ClawPanel">
</p>

<h1 align="center">ClawPanel</h1>

<p align="center">
  Switch-First-Steuerzentrale & lokaler Smart-Router für KI-Coding-CLIs und Agenten
</p>

<p align="center">
  <a href="README.md">🇨🇳 中文</a> | <a href="README.en.md">🇺🇸 English</a> | <a href="README.zh-TW.md">🇹🇼 繁體中文</a> | <a href="README.ja.md">🇯🇵 日本語</a> | <a href="README.ko.md">🇰🇷 한국어</a> | <a href="README.vi.md">🇻🇳 Tiếng Việt</a> | <a href="README.es.md">🇪🇸 Español</a> | <a href="README.pt.md">🇧🇷 Português</a> | <a href="README.ru.md">🇷🇺 Русский</a> | <a href="README.fr.md">🇫🇷 Français</a> | <strong>🇩🇪 Deutsch</strong>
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

**ClawPanel v1.0** ist eine **Switch-First-Steuerzentrale, ein lokaler Smart-Router und eine Full-Lifecycle-Betriebskonsole** für KI-Coding-CLIs, IDEs und Agenten. Verwalten Sie **28 verbreitete KI-Tools** sowie **5 tief integrierte Engines** ([OpenClaw](https://github.com/1186258278/OpenClawChineseTranslation), [Hermes Agent](https://github.com/nousresearch/hermes-agent), [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness), [OpenCode](https://github.com/anomalyco/opencode) und experimentelles [Pi](https://github.com/earendil-works/pi)) an einem Ort – mit **84/84 Befehls-Parität ohne Drift** zwischen Desktop (Rust + Tauri v2) und Headless Web (Node.js).

> 🌐 **Website**: [claw.qt.cool](https://claw.qt.cool/) | 📦 **Download**: [Offizielles Download-Center](https://claw.qt.cool/download) | 📚 **Doku**: [Dokumentationsindex](docs/index.md) | Fallback: [GitHub Releases](https://github.com/qingchencloud/clawpanel/releases/latest)

## ✨ Kernfunktionen von v1.0

- **🧭 KI-Workbench (28 KI-CLIs / IDEs / Agenten)** — Einheitliche Verwaltung für Claude Code, Codex CLI, ChatGPT Desktop, Antigravity, Gemini CLI, Grok Build (ehem. Cursor), Devin Desktop (ehem. Windsurf), Kimi Code, Qwen Code, MiniMax Code, GitHub Copilot CLI, Qoder CLI, Aider, AWS Kiro, Cline, Roo Code, XinTian Claw und 5 verwaltete Engines. Mit Installiert/Nicht-installiert-Filter, Anpinnen, Drag-Sortierung sowie Ein-Klick-Installation/Upgrade/Neuinstallation/Deinstallation inklusive Echtzeit-Fortschritt und Live-Logs.
- **⚡ Lokaler Smart-Router & Modellkanäle** — Vollständige SSE-Streaming-Übersetzung zwischen 4 Protokollen (Anthropic Messages / OpenAI Completions / OpenAI Responses / Google Gemini), Anfragekorrektur und automatisches Failover mit 3-stufigem Circuit Breaker. Enthält nur den offiziellen ClawPanel-Kanal (`claw.qt.cool` Ein-Klick-Anmeldung ohne API-Key) und bleibt offen für beliebige Drittanbieter oder lokale Modelle.
- **🧩 Geteilte Assets & atomarer Rollback** — Tool-übergreifende MCP-Server-Matrix, tool-bezogene globale Prompts-Workbench, Skills-Hub (lokale Erkennung / GitHub / ZIP-Import / Multi-Tool-Verteilung) sowie automatische SHA-256-Snapshots vor jedem Schreibvorgang mit bytegenauem Rollback.
- **📊 Traffic-/Kosten-Dashboard & Vollbild-Sitzungsbrowser** — Mehrperioden-KPIs und Cache-Trefferquote, sofortige USD/CNY-Umrechnung, Rankings nach Tool/Modell/Kanal, eigene Preisliste sowie einheitliche Sitzungssuche mit Markdown-Darstellung und Ein-Klick-Fortsetzung im Terminal.
- **🎨 8 offizielle Studio-Themes & 4 Layout-Systeme** — Aus der XinTian-Claw-Designsprache: Warm Paper Ink, Minimal Precision, Pure Native (Schwebende Insel), Midnight Command, Forest Pine, Swiss Poster (Top-Navigation), Star Workshop und Warm Coffee (Kompakt-Dock) mit `.clawtheme.json` Import/Export.
- **🖥️ Plattformübergreifende Dual-Runtime (Zero Drift)** — Desktop (Rust + Tauri v2 mit Tray-Schnellwechsel & Leichtgewicht-Modus) und Headless Web (Node.js + `node:sqlite` für Linux-Server / ARM64 / Docker) teilen alle 84/84 Befehlsverträge und SQLite WAL.

### 🌐 Website-Konto und offizielle Modelle

[claw.qt.cool](https://claw.qt.cool) ist die offizielle ClawPanel-Website. Mit einem verbundenen Website-Konto stehen **offizielle Modelle** im integrierten Assistenten und in jeder Engine zur Verfügung, ohne eigenen API-Schlüssel. Guthaben, Nutzung und Empfehlungsprämien werden auf der Website verwaltet. Eigene Schlüssel und die lokale Konfiguration bleiben unabhängig und jederzeit umschaltbar; die Anmeldung kann auch übersprungen werden.

### 🔥 Entwicklerboard- / Embedded-Geräte-Unterstützung

- **Orange Pi / Raspberry Pi / RK3588** — `npm run serve` zum Ausführen
- **Docker ARM64** — `docker run ghcr.io/qingchencloud/openclaw:latest`
- **Armbian / Debian / Ubuntu Server** — Automatische Architekturerkennung
- Kein Rust / Tauri / GUI erforderlich. Das grundlegende ClawPanel Web benötigt **Node.js 18+**; für vollständige Engine-Validierung wird Node.js 24.16.0+ (24.x) empfohlen. OpenClaw wird anhand von `engines.node` geprüft.

## 🖼️ v1.0.0 Oberflächen-Überblick

<p align="center">
  <a href="docs/v1-apps-paper.png"><img src="docs/v1-apps-paper.png" width="880" alt="AI-Workbench · Warmes Papier & Tinte (Standard-Hell)"></a>
</p>
<p align="center"><strong>AI-Workbench · Warmes Papier & Tinte (Standard-Hell)</strong> — <sub>Einheitliche Steuerung von 28 AI-Tools und 5 verwalteten Engines mit lokalem Router-Status und Zwei-Achsen-Filtern.</sub></p>

<table>
  <tr>
    <td width="50%" align="center">
      <a href="docs/v1-apps-dark.png"><img src="docs/v1-apps-dark.png" alt="AI-Workbench · Minimal Precision (Dunkel + Drawer)"></a><br>
      <strong>AI-Workbench · Minimal Precision (Dunkel + Drawer)</strong><br>
      <sub>Seitlicher Konfigurations-Drawer im dunklen Theme für Routing-Modus, Provider-Pool und Modellauswahl.</sub>
    </td>
    <td width="50%" align="center">
      <a href="docs/v1-router.png"><img src="docs/v1-router.png" alt="Lokaler Smart-Router & Provider-Pool"></a><br>
      <strong>Lokaler Smart-Router & Provider-Pool</strong><br>
      <sub>4-Protokoll-SSE-Proxy-Status, offizieller ClawPanel-Kanal sowie Drittanbieter und lokale Modelle mit Latenz & Guthaben.</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <a href="docs/v1-assets-prompts.png"><img src="docs/v1-assets-prompts.png" alt="Geteilte Assets · Globale Prompts-Workbench"></a><br>
      <strong>Geteilte Assets · Globale Prompts-Workbench</strong><br>
      <sub>App-Auswahlleiste mit offiziellen Icons, Live-Status der Regeldatei und Ein-Klick-Aktivierung von Presets.</sub>
    </td>
    <td width="50%" align="center">
      <a href="docs/v1-activity.png"><img src="docs/v1-activity.png" alt="Nutzungs- & Kosten-Observatorium"></a><br>
      <strong>Nutzungs- & Kosten-Observatorium</strong><br>
      <sub>5 KPI-Karten, Cache-Trefferquote, 14-Tage-SVG-Trenddiagramm und 3-Spalten-Aufschlüsselung nach App / Modell / Kanal.</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <a href="docs/v1-sessions.png"><img src="docs/v1-sessions.png" alt="Vollbild-Sitzungsbrowser"></a><br>
      <strong>Vollbild-Sitzungsbrowser</strong><br>
      <sub>App-Filter mit offiziellen Icons, Markdown-gerenderter Gesprächsverlauf und Ein-Klick-Wiederaufnahme im Terminal.</sub>
    </td>
    <td width="50%" align="center">
      <a href="docs/v1-themes.png"><img src="docs/v1-themes.png" alt="8 offizielle Studio-Themes & 4 Layouts"></a><br>
      <strong>8 offizielle Studio-Themes & 4 Layouts</strong><br>
      <sub>Zweispaltige Einstellungen mit 8 Miniatur-Theme-Vorschauen sowie `.clawtheme.json` Import/Export.</sub>
    </td>
  </tr>
</table>

## Community

Eine Community leidenschaftlicher KI-Agenten-Entwickler und -Enthusiasten — treten Sie bei!

<p align="center">
  <a href="https://discord.gg/U9AttmsNHh"><strong>Discord</strong></a>
  &nbsp;·&nbsp;
  <a href="https://t.me/clawpanel"><strong>Telegram</strong></a>
  &nbsp;·&nbsp;
  <a href="https://github.com/qingchencloud/clawpanel/discussions"><strong>Discussions</strong></a>
  &nbsp;·&nbsp;
  <a href="https://github.com/qingchencloud/clawpanel/issues/new"><strong>Issue melden</strong></a>
</p>

## 🧩 Tiefenverwaltungs-Workbenches für Engines

Klicken Sie in der KI-Workbench auf eine beliebige Engine-Karte, um deren eigene Konsole zu öffnen:

- **🤖 KI-Assistent (Neu)** — Integrierter KI-Assistent, 4 Modi + 8 Werkzeuge + interaktives Q&A
- **🧩 Multi-Engine-Architektur** — Unterstützt OpenClaw, Hermes Agent, DeepSeek Harness, OpenCode und experimentelle Pi; freie Umschaltung und unabhängige Verwaltung
- **🤖 Hermes Agent Chat** — Integrierte Hermes Agent Chat-Oberfläche, Tool-Aufruf-Visualisierung, Dateizugriff, SSE-Streaming
- **🖼️ Bilderkennung** — Screenshots einfügen oder Bilder ziehen, KI analysiert automatisch
- **Dashboard** — Systemübersicht, Echtzeit-Service-Monitoring
- **Serviceverwaltung** — OpenClaw / Hermes Gateway starten/stoppen, Versionserkennung und Upgrade
- **Modellkonfiguration** — Multi-Provider-Verwaltung, Batch-Konnektivitätstests, Drag-Sortierung
- **Gateway-Konfiguration** — Port, Zugriffsbereich, Auth-Token, Tailscale
- **Nachrichtenkanäle** — Einheitliche Verwaltung von Telegram, Discord, Feishu, DingTalk, QQ
- **Kommunikation & Automatisierung** — Nachrichteneinstellungen, Broadcast, Webhooks, Ausführungsgenehmigung
- **Nutzungsanalyse** — Token-Verbrauch, API-Kosten, Modell-/Provider-Rankings
- **Agent-Verwaltung** — Agent-CRUD, Identitätsbearbeitung, Workspace-Verwaltung
- **Chat** — Streaming, Markdown-Rendering, Sitzungsverwaltung
- **Geplante Aufgaben** — Cron-basierte Ausführung, Mehrkanalzustellung
- **Log-Viewer** — Echtzeit-Logs aus mehreren Quellen und Suche
- **Speicherverwaltung** — Speicherdateien ansehen/bearbeiten, ZIP-Export, Agent-Wechsel
- **Erweiterungswerkzeuge** — cftunnel-Tunnelverwaltung, ClawApp-Statusüberwachung
- **Über** — Versionsinformationen, Community-Links, verwandte Projekte

## Download & Installation

Besuchen Sie das [offizielle Download-Center](https://claw.qt.cool/download) für die neueste Version. GitHub Releases bleibt als Fallback verfügbar:

| Plattform | Installer |
|----------|----------|
| **Windows** | `.exe` (empfohlen) oder `.msi` |
| **macOS Apple Silicon** | `.dmg` (aarch64) |
| **macOS Intel** | `.dmg` (x64) |
| **Linux** | `.AppImage` / `.deb` / `.rpm` |

### Linux-Server (Web-Version)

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

## Schnellstart

1. **Ersteinrichtung** — Beim ersten Start automatische Erkennung von Node.js, Git, OpenClaw. Ein-Klick-Installation bei Bedarf
2. **Modelle konfigurieren** — KI-Anbieter hinzufügen (DeepSeek, OpenAI, Ollama usw.) und Konnektivität testen
3. **Gateway starten** — Zur Serviceverwaltung gehen, „Starten" klicken. Grüner Status = bereit
4. **Chat starten** — Zum Live-Chat gehen, Modell auswählen und Gespräch beginnen

## Technische Architektur

| Schicht | Technologie | Beschreibung |
|---------|-----------|-------------|
| Frontend | Vanilla JS + Vite 6 | Kein Framework, leichtgewichtig |
| Desktop-Backend | Rust + Tauri v2 + axum + rusqlite | Native Performance, Tray-Schnellwechsel, 4-Protokoll-Router |
| Web-Backend | Node.js Headless + `node:sqlite` | Ohne GUI, 84/84 Befehls-Parität (Linux / ARM64 / Docker) |
| Themes & Layouts | Pure CSS (CSS Variables) + `claw-ui-pack-v1` | 8 offizielle Themes + 4 Layouts, `.clawtheme.json` |

## Aus Quellcode bauen

```bash
git clone https://github.com/qingchencloud/clawpanel.git
cd clawpanel && npm install

# Desktop (erfordert Rust + Tauri v2)
npm run tauri dev        # Entwicklung
npm run tauri build      # Produktion

# Nur Web (kein Rust nötig)
npm run dev              # Hot Reload
npm run build && npm run serve  # Produktion
```

## Verwandte Projekte

| Projekt | Beschreibung |
|---------|-------------|
| [OpenClaw](https://github.com/1186258278/OpenClawChineseTranslation) | KI-Agenten-Framework |
| [ClawApp](https://github.com/qingchencloud/clawapp) | Plattformübergreifender mobiler Chat |
| [cftunnel](https://github.com/qingchencloud/cftunnel) | Cloudflare Tunnel Tool |

## Beitragen

Issues und Pull Requests sind willkommen. Siehe [CONTRIBUTING.md](CONTRIBUTING.md).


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

## Lizenz

[AGPL-3.0](LICENSE). Kontaktieren Sie uns für eine kommerzielle Lizenz.

© 2026 QingchenCloud | [claw.qt.cool](https://claw.qt.cool)
