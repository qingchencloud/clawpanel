<p align="center">
  <img src="public/images/logo.png" width="96" alt="ClawPanel">
</p>

<h1 align="center">ClawPanel</h1>

<p align="center">
  Central de controle unificada Switch-First e roteador inteligente local para CLIs e Agentes de IA
</p>

<p align="center">
  <a href="README.md">🇨🇳 中文</a> | <a href="README.en.md">🇺🇸 English</a> | <a href="README.zh-TW.md">🇹🇼 繁體中文</a> | <a href="README.ja.md">🇯🇵 日本語</a> | <a href="README.ko.md">🇰🇷 한국어</a> | <a href="README.vi.md">🇻🇳 Tiếng Việt</a> | <a href="README.es.md">🇪🇸 Español</a> | <strong>🇧🇷 Português</strong> | <a href="README.ru.md">🇷🇺 Русский</a> | <a href="README.fr.md">🇫🇷 Français</a> | <a href="README.de.md">🇩🇪 Deutsch</a>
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

**ClawPanel v1.0** é uma **central de controle unificada Switch-First, roteador inteligente local e console de operações de ciclo de vida completo** para CLIs, IDEs e Agentes de IA. Gerencie **28 ferramentas de IA populares** e **5 motores gerenciados em profundidade** ([OpenClaw](https://github.com/1186258278/OpenClawChineseTranslation), [Hermes Agent](https://github.com/nousresearch/hermes-agent), [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness), [OpenCode](https://github.com/anomalyco/opencode) e [Pi](https://github.com/earendil-works/pi) experimental) com **paridade 84/84 de comandos sem desvios** entre Desktop (Rust + Tauri v2) e Web Headless (Node.js).

> 🌐 **Website**: [claw.qt.cool](https://claw.qt.cool/) | 📦 **Download**: [Centro de download oficial](https://claw.qt.cool/download) | 📚 **Docs**: [Índice de documentação](docs/index.md) | Fallback: [GitHub Releases](https://github.com/qingchencloud/clawpanel/releases/latest)

## ✨ Recursos principais da v1.0

- **🧭 Bancada de IA (28 CLIs / IDEs / Agentes)** — Gestão unificada de Claude Code, Codex CLI, ChatGPT Desktop, Antigravity, Gemini CLI, Grok Build (antigo Cursor), Devin Desktop (antigo Windsurf), Kimi Code, Qwen Code, MiniMax Code, GitHub Copilot CLI, Qoder CLI, Aider, AWS Kiro, Cline, Roo Code, XinTian Claw e 5 motores gerenciados. Filtro instalados/não instalados, fixação e ordenação por arraste, além de instalar/atualizar/reinstalar/desinstalar em um clique com progresso em tempo real e logs em streaming.
- **⚡ Roteador inteligente local e canais de modelos** — Tradução SSE em tempo real entre 4 protocolos (Anthropic Messages / OpenAI Completions / OpenAI Responses / Google Gemini), retificação de requisições e failover automático com disjuntor de 3 estados. Traz apenas o Canal Oficial ClawPanel (`claw.qt.cool` login em um clique, sem API key) e conecta livremente a qualquer provedor externo ou modelo local.
- **🧩 Ativos compartilhados e rollback atômico** — Matriz multi-ferramenta de servidores MCP, bancada de Prompts globais por ferramenta, central de Skills (descoberta local / GitHub / importação ZIP / distribuição multi-ferramenta) e snapshots SHA-256 automáticos antes de cada gravação com rollback em nível de byte.
- **📊 Painel de tráfego/custos e navegador de sessões em tela cheia** — KPIs multi-janela e taxa de acerto de cache, conversão instantânea USD/CNY, rankings por ferramenta/modelo/canal, tabela personalizada de preços e busca unificada de sessões com renderização Markdown e retomada no terminal em um clique.
- **🎨 8 temas oficiais de estúdio e 4 sistemas de layout** — Baseados na linguagem de design XinTian Claw: Warm Paper Ink, Minimal Precision, Pure Native (Ilha flutuante), Midnight Command, Forest Pine, Swiss Poster (Barra superior), Star Workshop e Warm Coffee (Dock compacto), com importação/exportação `.clawtheme.json`.
- **🖥️ Runtime duplo multiplataforma (zero desvio)** — Desktop (Rust + Tauri v2 com troca rápida na bandeja e modo leve) e Web Headless (Node.js + `node:sqlite` para servidores Linux / ARM64 / Docker) compartilham todos os 84/84 contratos de comandos e SQLite WAL.

### 🌐 Conta do site e modelos oficiais

[claw.qt.cool](https://claw.qt.cool) é o site oficial do ClawPanel. Ao conectar sua conta do site, você pode usar os **modelos oficiais** no assistente integrado e em cada engine sem precisar da sua própria API key. Créditos, uso e recompensas de indicação são gerenciados no site. Suas chaves e a configuração local permanecem independentes e podem ser alternadas a qualquer momento; você também pode pular o login e continuar usando sua própria chave.

### 🔥 Suporte a placas de desenvolvimento / Dispositivos embarcados

- **Orange Pi / Raspberry Pi / RK3588** — `npm run serve` para executar
- **Docker ARM64** — `docker run ghcr.io/qingchencloud/openclaw:latest`
- **Armbian / Debian / Ubuntu Server** — Detecção automática de arquitetura
- Sem necessidade de Rust / Tauri / GUI. O Web básico requer **Node.js 18+**; para validar todos os motores, recomenda-se Node.js 24.16.0+ (24.x). O OpenClaw é validado conforme seu requisito `engines.node`.

## 🖼️ Galeria da interface v1.0.0

<p align="center">
  <a href="docs/v1-apps-paper.png"><img src="docs/v1-apps-paper.png" width="880" alt="Bancada AI · Papel & Tinta (Tema claro padrão)"></a>
</p>
<p align="center"><strong>Bancada AI · Papel & Tinta (Tema claro padrão)</strong> — <sub>Gestão unificada de 28 ferramentas AI e 5 motores gerenciados com status do roteador local e filtros de eixo duplo.</sub></p>

<table>
  <tr>
    <td width="50%" align="center">
      <a href="docs/v1-apps-dark.png"><img src="docs/v1-apps-dark.png" alt="Bancada AI · Precisão Minimalista (Escuro + Gaveta)"></a><br>
      <strong>Bancada AI · Precisão Minimalista (Escuro + Gaveta)</strong><br>
      <sub>Gaveta lateral de configuração no tema escuro para alternar modo de rota, provedor e modelos por nível.</sub>
    </td>
    <td width="50%" align="center">
      <a href="docs/v1-router.png"><img src="docs/v1-router.png" alt="Roteador inteligente local e pool de provedores"></a><br>
      <strong>Roteador inteligente local e pool de provedores</strong><br>
      <sub>Status do proxy SSE de 4 protocolos, Canal Oficial ClawPanel e provedores terceiros/locais com latência e saldo.</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <a href="docs/v1-assets-prompts.png"><img src="docs/v1-assets-prompts.png" alt="Ativos compartilhados · Bancada de Prompts globais"></a><br>
      <strong>Ativos compartilhados · Bancada de Prompts globais</strong><br>
      <sub>Seletor superior com ícones oficiais, status do arquivo de regras local e ativação de presets com um clique.</sub>
    </td>
    <td width="50%" align="center">
      <a href="docs/v1-activity.png"><img src="docs/v1-activity.png" alt="Observatório de uso e custos"></a><br>
      <strong>Observatório de uso e custos</strong><br>
      <sub>5 cartões KPI, taxa de acerto de cache, gráfico SVG de 14 dias e detalhamento em 3 colunas por App / Modelo / Provedor.</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <a href="docs/v1-sessions.png"><img src="docs/v1-sessions.png" alt="Explorador de sessões em tela cheia"></a><br>
      <strong>Explorador de sessões em tela cheia</strong><br>
      <sub>Filtros por ferramenta com ícones oficiais, renderização Markdown e retomada no terminal com um clique.</sub>
    </td>
    <td width="50%" align="center">
      <a href="docs/v1-themes.png"><img src="docs/v1-themes.png" alt="8 temas oficiais e 4 layouts"></a><br>
      <strong>8 temas oficiais e 4 layouts</strong><br>
      <sub>Configurações em 2 colunas com 8 miniaturas de temas e importação/exportação `.clawtheme.json`.</sub>
    </td>
  </tr>
</table>

## Comunidade

Uma comunidade de desenvolvedores e entusiastas apaixonados por AI Agents — junte-se!

<p align="center">
  <a href="https://discord.gg/U9AttmsNHh"><strong>Discord</strong></a>
  &nbsp;·&nbsp;
  <a href="https://t.me/clawpanel"><strong>Telegram</strong></a>
  &nbsp;·&nbsp;
  <a href="https://github.com/qingchencloud/clawpanel/discussions"><strong>Discussions</strong></a>
  &nbsp;·&nbsp;
  <a href="https://github.com/qingchencloud/clawpanel/issues/new"><strong>Reportar Issue</strong></a>
</p>

## 🧩 Bancadas de motores gerenciados

Clique em qualquer cartão de motor gerenciado na Bancada de IA para abrir seu console dedicado:

- **🤖 Assistente IA (Novo)** — Assistente IA integrado, 4 modos + 8 ferramentas + Q&A interativo
- **🧩 Arquitetura multi-motor** — Suporta OpenClaw, Hermes Agent, DeepSeek Harness, OpenCode e Pi experimental, comutação livre e gestão independente
- **🤖 Chat Hermes Agent** — Interface de chat Hermes Agent integrada, visualização de chamadas de ferramentas, acesso a arquivos, streaming SSE
- **🖼️ Reconhecimento de imagens** — Cole capturas ou arraste imagens, IA analisa automaticamente
- **Painel** — Visão geral do sistema, monitoramento de serviços em tempo real
- **Gestão de serviços** — Iniciar/parar OpenClaw / Hermes Gateway, detecção de versão e atualização
- **Configuração de modelos** — Gestão multi-provedor, testes de conectividade em lote, ordenação por arrasto
- **Configuração de Gateway** — Porta, escopo de acesso, Token de autenticação, Tailscale
- **Canais de mensagens** — Gestão unificada de Telegram, Discord, Feishu, DingTalk, QQ
- **Comunicação e automação** — Configurações de mensagens, broadcast, Webhooks, aprovação de execução
- **Análise de uso** — Uso de tokens, custos de API, rankings de modelos/provedores
- **Gestão de Agents** — CRUD de Agents, edição de identidade, gestão de workspace
- **Chat** — Streaming, renderização Markdown, gestão de sessões
- **Tarefas agendadas** — Execução agendada com Cron, entrega multicanal
- **Visualizador de logs** — Logs em tempo real multi-fonte e busca por palavras-chave
- **Gestão de memória** — Ver/editar arquivos de memória, exportar ZIP, trocar Agent
- **Ferramentas de extensão** — Gestão de túneis cftunnel, monitoramento do ClawApp
- **Sobre** — Informações de versão, links da comunidade, projetos relacionados

## Download e instalação

Acesse o [centro de download oficial](https://claw.qt.cool/download) para a versão mais recente. GitHub Releases continua disponível como fallback:

| Plataforma | Instalador |
|-----------|-----------|
| **Windows** | `.exe` (recomendado) ou `.msi` |
| **macOS Apple Silicon** | `.dmg` (aarch64) |
| **macOS Intel** | `.dmg` (x64) |
| **Linux** | `.AppImage` / `.deb` / `.rpm` |

### Servidor Linux (Versão Web)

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

## Início rápido

1. **Configuração inicial** — Primeira execução detecta automaticamente Node.js, Git, OpenClaw. Instalação com um clique se necessário
2. **Configurar modelos** — Adicionar provedores de IA (DeepSeek, OpenAI, Ollama, etc.) e testar conectividade
3. **Iniciar Gateway** — Ir para Gestão de serviços, clicar em "Iniciar". Status verde = pronto
4. **Começar a conversar** — Ir para Chat ao vivo, selecionar modelo e iniciar conversa

## Arquitetura técnica

| Camada | Tecnologia | Descrição |
|--------|-----------|-----------|
| Frontend | Vanilla JS + Vite 6 | Sem framework, leve |
| Backend Desktop | Rust + Tauri v2 + axum + rusqlite | Performance nativa, troca na bandeja, roteador de 4 protocolos |
| Backend Web | Node.js Headless + `node:sqlite` | Sem GUI, paridade 84/84 comandos (Linux / ARM64 / Docker) |
| Temas e layouts | Pure CSS (CSS Variables) + `claw-ui-pack-v1` | 8 temas oficiais + 4 layouts, suporte `.clawtheme.json` |

## Compilar a partir do código-fonte

```bash
git clone https://github.com/qingchencloud/clawpanel.git
cd clawpanel && npm install

# Desktop (requer Rust + Tauri v2)
npm run tauri dev        # Desenvolvimento
npm run tauri build      # Produção

# Apenas Web (sem Rust)
npm run dev              # Hot reload
npm run build && npm run serve  # Produção
```

## Projetos relacionados

| Projeto | Descrição |
|---------|-----------|
| [OpenClaw](https://github.com/1186258278/OpenClawChineseTranslation) | Framework AI Agent |
| [ClawApp](https://github.com/qingchencloud/clawapp) | Cliente móvel multiplataforma |
| [cftunnel](https://github.com/qingchencloud/cftunnel) | Ferramenta Cloudflare Tunnel |

## Contribuir

Issues e Pull Requests são bem-vindos. Veja [CONTRIBUTING.md](CONTRIBUTING.md).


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

## Licença

[AGPL-3.0](LICENSE). Contate-nos para licença comercial.

© 2026 QingchenCloud | [claw.qt.cool](https://claw.qt.cool)
