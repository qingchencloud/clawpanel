<p align="center">
  <img src="public/images/logo.png" width="96" alt="ClawPanel">
</p>

<h1 align="center">ClawPanel</h1>

<p align="center">
  Centre de contrôle unifié Switch-First et routeur intelligent local pour CLI et Agents IA
</p>

<p align="center">
  <a href="README.md">🇨🇳 中文</a> | <a href="README.en.md">🇺🇸 English</a> | <a href="README.zh-TW.md">🇹🇼 繁體中文</a> | <a href="README.ja.md">🇯🇵 日本語</a> | <a href="README.ko.md">🇰🇷 한국어</a> | <a href="README.vi.md">🇻🇳 Tiếng Việt</a> | <a href="README.es.md">🇪🇸 Español</a> | <a href="README.pt.md">🇧🇷 Português</a> | <a href="README.ru.md">🇷🇺 Русский</a> | <strong>🇫🇷 Français</strong> | <a href="README.de.md">🇩🇪 Deutsch</a>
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

**ClawPanel v1.0** est un **centre de contrôle unifié Switch-First, routeur intelligent local et console d'exploitation de cycle de vie complet** pour CLI, IDE et Agents de développement IA. Pilotez **28 outils IA majeurs** et **5 moteurs gérés en profondeur** ([OpenClaw](https://github.com/1186258278/OpenClawChineseTranslation), [Hermes Agent](https://github.com/nousresearch/hermes-agent), [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness), [OpenCode](https://github.com/anomalyco/opencode) et [Pi](https://github.com/earendil-works/pi) expérimental) avec une **parité 84/84 commandes sans dérive** entre Bureau (Rust + Tauri v2) et Web Headless (Node.js).

> 🌐 **Site web** : [claw.qt.cool](https://claw.qt.cool/) | 📦 **Télécharger** : [Centre de téléchargement officiel](https://claw.qt.cool/download) | 📚 **Docs** : [Index de la documentation](docs/index.md) | Secours : [GitHub Releases](https://github.com/qingchencloud/clawpanel/releases/latest)

## ✨ Capacités clés de la v1.0

- **🧭 Établi IA (28 CLI / IDE / Agents majeurs)** — Gestion unifiée de Claude Code, Codex CLI, ChatGPT Desktop, Antigravity, Gemini CLI, Grok Build (ex-Cursor), Devin Desktop (ex-Windsurf), Kimi Code, Qwen Code, MiniMax Code, GitHub Copilot CLI, Qoder CLI, Aider, AWS Kiro, Cline, Roo Code, XinTian Claw et 5 moteurs gérés. Filtre installé/non installé, épinglage et tri par glisser-déposer, installation/mise à niveau/réinstallation/désinstallation en un clic avec progression en temps réel et journaux en streaming.
- **⚡ Routeur intelligent local & canaux de modèles** — Traduction SSE complète entre 4 protocoles (Anthropic Messages / OpenAI Completions / OpenAI Responses / Google Gemini), correction de requêtes et basculement automatique (Failover) à disjoncteur 3 états. Intègre uniquement le Canal Officiel ClawPanel (`claw.qt.cool` connexion en un clic sans clé API), ouvert à tout fournisseur tiers ou modèle local.
- **🧩 Ressources partagées & retour arrière atomique** — Matrice MCP multi-outils, établi de Prompts globaux par outil, hub Skills (découverte locale / GitHub / import ZIP / distribution multi-outils) et instantanés SHA-256 automatiques avant chaque écriture avec restauration au niveau de l'octet.
- **📊 Tableau de bord trafic/coûts & navigateur de sessions plein écran** — KPI multi-périodes et taux de succès du cache, conversion USD/CNY instantanée, classements par outil/modèle/canal, grille tarifaire personnalisable, recherche unifiée des sessions avec rendu Markdown et reprise en un clic dans le terminal.
- **🎨 8 thèmes studio officiels & 4 systèmes de mise en page** — Issus du langage visuel XinTian Claw : Warm Paper Ink, Minimal Precision, Pure Native (Îlot flottant), Midnight Command, Forest Pine, Swiss Poster (Barre supérieure), Star Workshop et Warm Coffee (Dock compact), avec import/export `.clawtheme.json`.
- **🖥️ Double runtime multiplateforme (zéro dérive)** — Bureau (Rust + Tauri v2, bascule rapide en barre d'état + mode léger) et Web Headless (Node.js + `node:sqlite` pour serveurs Linux / ARM64 / Docker) partagent les 84/84 contrats de commandes et SQLite WAL.

### 🌐 Compte du site et modèles officiels

[claw.qt.cool](https://claw.qt.cool) est le site officiel de ClawPanel. En connectant votre compte du site, vous pouvez utiliser les **modèles officiels** dans l’assistant intégré et chaque moteur sans fournir votre propre clé API. Les crédits, l’usage et les récompenses de parrainage sont gérés sur le site. Vos clés et la configuration locale restent indépendantes et permutables à tout moment ; vous pouvez aussi ignorer la connexion et continuer avec votre propre clé.

### 🔥 Support cartes de développement / Appareils embarqués

- **Orange Pi / Raspberry Pi / RK3588** — `npm run serve` pour exécuter
- **Docker ARM64** — `docker run ghcr.io/qingchencloud/openclaw:latest`
- **Armbian / Debian / Ubuntu Server** — Détection automatique d'architecture
- Sans Rust / Tauri / GUI. Le Web de base nécessite **Node.js 18+** ; pour valider tous les moteurs, Node.js 24.16.0+ (24.x) est recommandé. OpenClaw est vérifié selon son exigence `engines.node`.

## 🖼️ Aperçu de l’interface v1.0.0

<p align="center">
  <a href="docs/v1-apps-paper.png"><img src="docs/v1-apps-paper.png" width="880" alt="Établi AI · Papier & Encre (Thème clair par défaut)"></a>
</p>
<p align="center"><strong>Établi AI · Papier & Encre (Thème clair par défaut)</strong> — <sub>Pilotage unifié de 28 outils AI et 5 moteurs gérés avec télémétrie du routeur local et filtres double axe.</sub></p>

<table>
  <tr>
    <td width="50%" align="center">
      <a href="docs/v1-apps-dark.png"><img src="docs/v1-apps-dark.png" alt="Établi AI · Précision Minimale (Sombre + Tiroir)"></a><br>
      <strong>Établi AI · Précision Minimale (Sombre + Tiroir)</strong><br>
      <sub>Tiroir latéral de configuration en thème sombre pour choisir le mode de routage, le fournisseur et le modèle.</sub>
    </td>
    <td width="50%" align="center">
      <a href="docs/v1-router.png"><img src="docs/v1-router.png" alt="Routeur intelligent local & pool de fournisseurs"></a><br>
      <strong>Routeur intelligent local & pool de fournisseurs</strong><br>
      <sub>Statut du proxy SSE 4 protocoles, Canal Officiel ClawPanel et fournisseurs tiers/locaux avec latence et solde.</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <a href="docs/v1-assets-prompts.png"><img src="docs/v1-assets-prompts.png" alt="Ressources partagées · Prompts globaux"></a><br>
      <strong>Ressources partagées · Prompts globaux</strong><br>
      <sub>Barre de sélection avec icônes officielles, statut du fichier de règles local et activation des presets en un clic.</sub>
    </td>
    <td width="50%" align="center">
      <a href="docs/v1-activity.png"><img src="docs/v1-activity.png" alt="Observatoire d’usage et des coûts"></a><br>
      <strong>Observatoire d’usage et des coûts</strong><br>
      <sub>5 cartes KPI, taux de cache, graphique SVG sur 14 jours et répartition sur 3 colonnes par Outil / Modèle / Canal.</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <a href="docs/v1-sessions.png"><img src="docs/v1-sessions.png" alt="Explorateur de sessions plein écran"></a><br>
      <strong>Explorateur de sessions plein écran</strong><br>
      <sub>Filtrage par outil avec icônes officielles, rendu Markdown des échanges et reprise en terminal en un clic.</sub>
    </td>
    <td width="50%" align="center">
      <a href="docs/v1-themes.png"><img src="docs/v1-themes.png" alt="8 thèmes officiels & 4 mises en page"></a><br>
      <strong>8 thèmes officiels & 4 mises en page</strong><br>
      <sub>Paramètres en 2 colonnes avec 8 aperçus de thèmes miniatures et import/export `.clawtheme.json`.</sub>
    </td>
  </tr>
</table>

## Communauté

Une communauté de développeurs et d'enthousiastes passionnés par les agents IA — rejoignez-nous !

<p align="center">
  <a href="https://discord.gg/U9AttmsNHh"><strong>Discord</strong></a>
  &nbsp;·&nbsp;
  <a href="https://t.me/clawpanel"><strong>Telegram</strong></a>
  &nbsp;·&nbsp;
  <a href="https://github.com/qingchencloud/clawpanel/discussions"><strong>Discussions</strong></a>
  &nbsp;·&nbsp;
  <a href="https://github.com/qingchencloud/clawpanel/issues/new"><strong>Signaler un Issue</strong></a>
</p>

## 🧩 Établis des moteurs gérés en profondeur

Cliquez sur n'importe quelle carte de moteur géré depuis l'Établi IA pour ouvrir sa console dédiée :

- **🤖 Assistant IA (Nouveau)** — Assistant IA intégré, 4 modes + 8 outils + Q&A interactif
- **🧩 Architecture multi-moteur** — Support d'OpenClaw, Hermes Agent, DeepSeek Harness, OpenCode et Pi expérimental, avec commutation libre et gestion indépendante
- **🤖 Chat Hermes Agent** — Interface de chat Hermes Agent intégrée, visualisation des appels d'outils, accès aux fichiers, streaming SSE
- **🖼️ Reconnaissance d'images** — Collez des captures d'écran ou glissez des images, l'IA analyse automatiquement
- **Tableau de bord** — Vue d'ensemble du système, surveillance des services en temps réel
- **Gestion des services** — Démarrage/arrêt d'OpenClaw / Hermes Gateway, détection de version et mise à jour
- **Configuration des modèles** — Gestion multi-fournisseurs, tests de connectivité par lots, tri par glisser-déposer
- **Configuration du Gateway** — Port, portée d'accès, Token d'authentification, Tailscale
- **Canaux de messagerie** — Gestion unifiée de Telegram, Discord, Feishu, DingTalk, QQ
- **Communication et automatisation** — Paramètres de messages, diffusion, Webhooks, approbation d'exécution
- **Analyse d'utilisation** — Utilisation des tokens, coûts API, classements modèles/fournisseurs
- **Gestion des Agents** — CRUD des Agents, édition d'identité, gestion du workspace
- **Chat** — Streaming, rendu Markdown, gestion des sessions
- **Tâches planifiées** — Exécution planifiée par Cron, livraison multicanal
- **Visionneuse de logs** — Logs en temps réel multi-sources et recherche par mots-clés
- **Gestion de la mémoire** — Voir/éditer les fichiers mémoire, export ZIP, changement d'Agent
- **Outils d'extension** — Gestion de tunnels cftunnel, surveillance ClawApp
- **À propos** — Informations de version, liens communautaires, projets associés

## Télécharger et installer

Rendez-vous sur le [centre de téléchargement officiel](https://claw.qt.cool/download) pour la dernière version. GitHub Releases reste disponible en secours :

| Plateforme | Installateur |
|-----------|-------------|
| **Windows** | `.exe` (recommandé) ou `.msi` |
| **macOS Apple Silicon** | `.dmg` (aarch64) |
| **macOS Intel** | `.dmg` (x64) |
| **Linux** | `.AppImage` / `.deb` / `.rpm` |

### Serveur Linux (Version Web)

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

## Démarrage rapide

1. **Configuration initiale** — Le premier lancement détecte automatiquement Node.js, Git, OpenClaw. Installation en un clic si nécessaire
2. **Configurer les modèles** — Ajouter des fournisseurs d'IA (DeepSeek, OpenAI, Ollama, etc.) et tester la connectivité
3. **Démarrer le Gateway** — Aller dans Gestion des services, cliquer sur « Démarrer ». Statut vert = prêt
4. **Commencer à discuter** — Aller dans Chat en direct, sélectionner un modèle et commencer la conversation

## Architecture technique

| Couche | Technologie | Description |
|--------|-----------|-------------|
| Frontend | Vanilla JS + Vite 6 | Sans framework, léger |
| Backend Bureau | Rust + Tauri v2 + axum + rusqlite | Performance native, bascule barre d'état, routeur 4 protocoles |
| Backend Web | Node.js Headless + `node:sqlite` | Sans GUI, parité 84/84 commandes (Linux / ARM64 / Docker) |
| Thèmes & mises en page | Pure CSS (CSS Variables) + `claw-ui-pack-v1` | 8 thèmes officiels + 4 mises en page, format `.clawtheme.json` |

## Compiler depuis les sources

```bash
git clone https://github.com/qingchencloud/clawpanel.git
cd clawpanel && npm install

# Bureau (nécessite Rust + Tauri v2)
npm run tauri dev        # Développement
npm run tauri build      # Production

# Web uniquement (sans Rust)
npm run dev              # Hot reload
npm run build && npm run serve  # Production
```

## Projets associés

| Projet | Description |
|--------|-------------|
| [OpenClaw](https://github.com/1186258278/OpenClawChineseTranslation) | Framework d'agents IA |
| [ClawApp](https://github.com/qingchencloud/clawapp) | Client mobile multiplateforme |
| [cftunnel](https://github.com/qingchencloud/cftunnel) | Outil Cloudflare Tunnel |

## Contribuer

Les Issues et Pull Requests sont les bienvenus. Voir [CONTRIBUTING.md](CONTRIBUTING.md).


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

## Licence

[AGPL-3.0](LICENSE). Contactez-nous pour une licence commerciale.

© 2026 QingchenCloud | [claw.qt.cool](https://claw.qt.cool)
