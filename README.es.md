<p align="center">
  <img src="public/images/logo.png" width="96" alt="ClawPanel">
</p>

<h1 align="center">ClawPanel</h1>

<p align="center">
  Centro de control unificado Switch-First y enrutador inteligente local para CLIs y Agentes de IA
</p>

<p align="center">
  <a href="README.md">🇨🇳 中文</a> | <a href="README.en.md">🇺🇸 English</a> | <a href="README.zh-TW.md">🇹🇼 繁體中文</a> | <a href="README.ja.md">🇯🇵 日本語</a> | <a href="README.ko.md">🇰🇷 한국어</a> | <a href="README.vi.md">🇻🇳 Tiếng Việt</a> | <strong>🇪🇸 Español</strong> | <a href="README.pt.md">🇧🇷 Português</a> | <a href="README.ru.md">🇷🇺 Русский</a> | <a href="README.fr.md">🇫🇷 Français</a> | <a href="README.de.md">🇩🇪 Deutsch</a>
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

**ClawPanel v1.0** es un **centro de control unificado Switch-First, enrutador inteligente local y consola de operaciones de ciclo de vida completo** para CLIs, IDEs y Agentes de programación con IA. Administra **28 herramientas de IA populares** y **5 motores gestionados en profundidad** ([OpenClaw](https://github.com/1186258278/OpenClawChineseTranslation), [Hermes Agent](https://github.com/nousresearch/hermes-agent), [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness), [OpenCode](https://github.com/anomalyco/opencode) y [Pi](https://github.com/earendil-works/pi) experimental) con **paridad de 84/84 comandos sin deriva** entre Escritorio (Rust + Tauri v2) y Web Headless (Node.js).

> 🌐 **Sitio web**: [claw.qt.cool](https://claw.qt.cool/) | 📦 **Descargar**: [Centro de descargas oficial](https://claw.qt.cool/download) | 📚 **Docs**: [Índice de documentación](docs/index.md) | Alternativa: [GitHub Releases](https://github.com/qingchencloud/clawpanel/releases/latest)

## ✨ Capacidades principales de v1.0

- **🧭 Mesa de herramientas IA (28 CLIs / IDEs / Agentes)** — Gestión unificada de Claude Code, Codex CLI, ChatGPT Desktop, Antigravity, Gemini CLI, Grok Build (antes Cursor), Devin Desktop (antes Windsurf), Kimi Code, Qwen Code, MiniMax Code, GitHub Copilot CLI, Qoder CLI, Aider, AWS Kiro, Cline, Roo Code, XinTian Claw y 5 motores gestionados. Incluye filtro instaladas/no instaladas, fijado y orden por arrastre, e instalación/actualización/reinstalación/desinstalación con progreso en tiempo real y registros en streaming.
- **⚡ Enrutador inteligente local y canales de modelos** — Traducción SSE completa entre 4 protocolos (Anthropic Messages / OpenAI Completions / OpenAI Responses / Google Gemini), corrección de solicitudes y conmutación por error (Failover) con disyuntor de 3 estados. Solo incluye el Canal Oficial de ClawPanel (`claw.qt.cool` con inicio de sesión en un clic, sin API key), completamente abierto a cualquier proveedor externo o modelo local.
- **🧩 Activos compartidos y reversión atómica** — Matriz multi-herramienta de servidores MCP, mesa de Prompts globales por herramienta, centro de Skills (descubrimiento local / GitHub / importación ZIP / distribución multi-herramienta) y instantáneas SHA-256 automáticas antes de cada escritura con reversión a nivel de bytes.
- **📊 Panel de tráfico/costos y navegador de sesiones a pantalla completa** — KPIs multiventana y tasa de aciertos de caché, conversión instantánea USD/CNY, rankings por herramienta/modelo/canal, tabla de tarifas personalizada y búsqueda unificada de sesiones con renderizado Markdown y reanudación en terminal en un clic.
- **🎨 8 temas oficiales de estudio y 4 sistemas de diseño** — Inspirados en XinTian Claw: Warm Paper Ink, Minimal Precision, Pure Native (Isla flotante), Midnight Command, Forest Pine, Swiss Poster (Barra superior), Star Workshop y Warm Coffee (Dock compacto), con importación/exportación `.clawtheme.json`.
- **🖥️ Doble runtime multiplataforma (sin deriva)** — Escritorio (Rust + Tauri v2 con cambio rápido en bandeja y modo ligero) y Web Headless (Node.js + `node:sqlite` para servidores Linux / ARM64 / Docker) comparten los 84/84 contratos de comandos y SQLite WAL.

### 🌐 Cuenta web y modelos oficiales

[claw.qt.cool](https://claw.qt.cool) es el sitio web oficial de ClawPanel. Al conectar tu cuenta web puedes usar **modelos oficiales** en el asistente integrado y en cada motor sin aportar tu propia API key. Los créditos, el uso y las recompensas por invitación se gestionan en el sitio web. Tus claves y la configuración local se mantienen independientes y puedes alternarlas cuando quieras; también puedes omitir el inicio de sesión y seguir usando tu propia clave.

### 🔥 Soporte para placas de desarrollo / Dispositivos embebidos

- **Orange Pi / Raspberry Pi / RK3588** — `npm run serve` para ejecutar
- **Docker ARM64** — `docker run ghcr.io/qingchencloud/openclaw:latest`
- **Armbian / Debian / Ubuntu Server** — Detección automática de arquitectura
- Sin necesidad de Rust / Tauri / GUI. El Web básico requiere **Node.js 18+**; para validar todos los motores se recomienda Node.js 24.16.0+ (24.x). OpenClaw se valida según su requisito `engines.node`.

## 🖼️ Galería de interfaz v1.0.0

<p align="center">
  <a href="docs/v1-apps-paper.png"><img src="docs/v1-apps-paper.png" width="880" alt="Mesa de trabajo AI · Papel y Tinta (Tema claro predeterminado)"></a>
</p>
<p align="center"><strong>Mesa de trabajo AI · Papel y Tinta (Tema claro predeterminado)</strong> — <sub>Control unificado de 28 herramientas AI y 5 motores gestionados con estado del enrutador local y filtros de doble eje.</sub></p>

<table>
  <tr>
    <td width="50%" align="center">
      <a href="docs/v1-apps-dark.png"><img src="docs/v1-apps-dark.png" alt="Mesa de trabajo AI · Precisión Minimalista (Oscuro + Panel lateral)"></a><br>
      <strong>Mesa de trabajo AI · Precisión Minimalista (Oscuro + Panel lateral)</strong><br>
      <sub>Panel de configuración lateral en modo oscuro para elegir modo de ruta, proveedor y selector de modelos.</sub>
    </td>
    <td width="50%" align="center">
      <a href="docs/v1-router.png"><img src="docs/v1-router.png" alt="Enrutador inteligente local y pool de proveedores"></a><br>
      <strong>Enrutador inteligente local y pool de proveedores</strong><br>
      <sub>Estado del proxy SSE de 4 protocolos, Canal Oficial ClawPanel y proveedores locales o externos con latencia y saldo.</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <a href="docs/v1-assets-prompts.png"><img src="docs/v1-assets-prompts.png" alt="Activos compartidos · Prompts globales"></a><br>
      <strong>Activos compartidos · Prompts globales</strong><br>
      <sub>Barra superior con iconos oficiales, estado en vivo del archivo de reglas y activación de presets en un clic.</sub>
    </td>
    <td width="50%" align="center">
      <a href="docs/v1-activity.png"><img src="docs/v1-activity.png" alt="Observatorio de uso y costos"></a><br>
      <strong>Observatorio de uso y costos</strong><br>
      <sub>5 tarjetas KPI, tasa de acierto de caché, gráfico SVG de 14 días y desglose en 3 columnas por App / Modelo / Proveedor.</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <a href="docs/v1-sessions.png"><img src="docs/v1-sessions.png" alt="Explorador de sesiones a pantalla completa"></a><br>
      <strong>Explorador de sesiones a pantalla completa</strong><br>
      <sub>Filtros por herramienta con iconos oficiales, conversación en Markdown y reanudación en terminal en un clic.</sub>
    </td>
    <td width="50%" align="center">
      <a href="docs/v1-themes.png"><img src="docs/v1-themes.png" alt="8 temas oficiales y 4 diseños de navegación"></a><br>
      <strong>8 temas oficiales y 4 diseños de navegación</strong><br>
      <sub>Panel de ajustes en 2 columnas con 8 vistas previas de temas e importación/exportación `.clawtheme.json`.</sub>
    </td>
  </tr>
</table>

## Comunidad

Una comunidad de desarrolladores y entusiastas apasionados por los AI Agents — ¡únete!

<p align="center">
  <a href="https://discord.gg/U9AttmsNHh"><strong>Discord</strong></a>
  &nbsp;·&nbsp;
  <a href="https://t.me/clawpanel"><strong>Telegram</strong></a>
  &nbsp;·&nbsp;
  <a href="https://github.com/qingchencloud/clawpanel/discussions"><strong>Discussions</strong></a>
  &nbsp;·&nbsp;
  <a href="https://github.com/qingchencloud/clawpanel/issues/new"><strong>Reportar Issue</strong></a>
</p>

## 🧩 Mesas de trabajo de motores gestionados

Haz clic en cualquier tarjeta de motor gestionado en la mesa de herramientas para abrir su consola dedicada:

- **🤖 Asistente IA (Nuevo)** — Asistente IA integrado, 4 modos + 8 herramientas + Q&A interactivo
- **🧩 Arquitectura multi-motor** — Soporta OpenClaw, Hermes Agent, DeepSeek Harness, OpenCode y Pi experimental, conmutación libre y gestión independiente
- **🤖 Chat Hermes Agent** — Interfaz de chat Hermes Agent integrada, visualización de llamadas a herramientas, acceso a archivos, streaming SSE
- **🖼️ Reconocimiento de imágenes** — Pega capturas o arrastra imágenes, IA analiza automáticamente
- **Panel** — Vista general del sistema, monitoreo de servicios en tiempo real
- **Gestión de servicios** — Inicio/parada de OpenClaw / Hermes Gateway, detección de versión y actualización
- **Configuración de modelos** — Gestión multi-proveedor, pruebas de conectividad por lotes, ordenar arrastrando
- **Configuración de Gateway** — Puerto, alcance de acceso, Token de autenticación, Tailscale
- **Canales de mensajería** — Gestión unificada de Telegram, Discord, Feishu, DingTalk, QQ
- **Comunicación y automatización** — Configuración de mensajes, difusión, Webhooks, aprobación de ejecución
- **Análisis de uso** — Uso de tokens, costos API, rankings de modelos/proveedores
- **Gestión de Agents** — CRUD de Agents, edición de identidad, gestión de workspace
- **Chat** — Streaming, renderizado Markdown, gestión de sesiones
- **Tareas programadas** — Ejecución programada con Cron, entrega multicanal
- **Visor de logs** — Logs en tiempo real multi-fuente y búsqueda por palabras clave
- **Gestión de memoria** — Ver/editar archivos de memoria, exportar ZIP, cambiar Agent
- **Herramientas de extensión** — Gestión de túneles cftunnel, monitoreo de ClawApp
- **Acerca de** — Información de versión, enlaces de comunidad, proyectos relacionados

## Descargar e instalar

Visita el [centro de descargas oficial](https://claw.qt.cool/download) para la última versión. GitHub Releases sigue disponible como alternativa:

| Plataforma | Instalador |
|-----------|-----------|
| **Windows** | `.exe` (recomendado) o `.msi` |
| **macOS Apple Silicon** | `.dmg` (aarch64) |
| **macOS Intel** | `.dmg` (x64) |
| **Linux** | `.AppImage` / `.deb` / `.rpm` |

### Servidor Linux (Versión Web)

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

## Inicio rápido

1. **Configuración inicial** — Primera ejecución detecta automáticamente Node.js, Git, OpenClaw. Instalación con un clic si falta
2. **Configurar modelos** — Añadir proveedores de IA (DeepSeek, OpenAI, Ollama, etc.) y probar conectividad
3. **Iniciar Gateway** — Ir a Gestión de servicios, clic en "Iniciar". Estado verde = listo
4. **Empezar a chatear** — Ir a Chat en vivo, seleccionar modelo y comenzar conversación

## Arquitectura técnica

| Capa | Tecnología | Descripción |
|------|-----------|-------------|
| Frontend | Vanilla JS + Vite 6 | Sin framework, ligero |
| Backend Escritorio | Rust + Tauri v2 + axum + rusqlite | Rendimiento nativo, cambio en bandeja, enrutador de 4 protocolos |
| Backend Web | Node.js Headless + `node:sqlite` | Sin GUI, paridad de 84/84 comandos (Linux / ARM64 / Docker) |
| Temas y diseños | Pure CSS (CSS Variables) + `claw-ui-pack-v1` | 8 temas oficiales + 4 diseños, soporte `.clawtheme.json` |

## Compilar desde código fuente

```bash
git clone https://github.com/qingchencloud/clawpanel.git
cd clawpanel && npm install

# Escritorio (requiere Rust + Tauri v2)
npm run tauri dev        # Desarrollo
npm run tauri build      # Producción

# Solo Web (sin Rust)
npm run dev              # Hot reload
npm run build && npm run serve  # Producción
```

## Proyectos relacionados

| Proyecto | Descripción |
|----------|-------------|
| [OpenClaw](https://github.com/1186258278/OpenClawChineseTranslation) | Framework AI Agent |
| [ClawApp](https://github.com/qingchencloud/clawapp) | Cliente móvil multiplataforma |
| [cftunnel](https://github.com/qingchencloud/cftunnel) | Herramienta Cloudflare Tunnel |

## Contribuir

Issues y Pull Requests son bienvenidos. Ver [CONTRIBUTING.md](CONTRIBUTING.md).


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

## Licencia

[AGPL-3.0](LICENSE). Contactar para licencia comercial.

© 2026 QingchenCloud | [claw.qt.cool](https://claw.qt.cool)
