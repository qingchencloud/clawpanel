<p align="center">
  <img src="public/images/logo.png" width="96" alt="ClawPanel">
</p>

<h1 align="center">ClawPanel</h1>

<p align="center">
  Единый Switch-First центр управления и локальный умный маршрутизатор для AI CLI и агентов
</p>

<p align="center">
  <a href="README.md">🇨🇳 中文</a> | <a href="README.en.md">🇺🇸 English</a> | <a href="README.zh-TW.md">🇹🇼 繁體中文</a> | <a href="README.ja.md">🇯🇵 日本語</a> | <a href="README.ko.md">🇰🇷 한국어</a> | <a href="README.vi.md">🇻🇳 Tiếng Việt</a> | <a href="README.es.md">🇪🇸 Español</a> | <a href="README.pt.md">🇧🇷 Português</a> | <strong>🇷🇺 Русский</strong> | <a href="README.fr.md">🇫🇷 Français</a> | <a href="README.de.md">🇩🇪 Deutsch</a>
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

**ClawPanel v1.0** — это **единый Switch-First центр управления, локальный умный маршрутизатор и консоль полного жизненного цикла** для AI Coding CLI, IDE и агентов. Управляйте **28 популярными ИИ-инструментами** и **5 глубоко интегрированными движками** ([OpenClaw](https://github.com/1186258278/OpenClawChineseTranslation), [Hermes Agent](https://github.com/nousresearch/hermes-agent), [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness), [OpenCode](https://github.com/anomalyco/opencode) и экспериментальным [Pi](https://github.com/earendil-works/pi)) с **полным паритетом 84/84 команд** между Десктопом (Rust + Tauri v2) и Web Headless (Node.js).

> 🌐 **Сайт**: [claw.qt.cool](https://claw.qt.cool/) | 📦 **Скачать**: [официальный центр загрузки](https://claw.qt.cool/download) | 📚 **Документация**: [навигация](docs/index.md) | Резерв: [GitHub Releases](https://github.com/qingchencloud/clawpanel/releases/latest)

## ✨ Ключевые возможности v1.0

- **🧭 Рабочий стол ИИ (28 популярных AI CLI / IDE / агентов)** — Единое управление Claude Code, Codex CLI, ChatGPT Desktop, Antigravity, Gemini CLI, Grok Build (ранее Cursor), Devin Desktop (ранее Windsurf), Kimi Code, Qwen Code, MiniMax Code, GitHub Copilot CLI, Qoder CLI, Aider, AWS Kiro, Cline, Roo Code, XinTian Claw и 5 управляемыми движками. Фильтр «установлено / не установлено», закрепление, сортировка перетаскиванием, установка/обновление/переустановка/удаление в один клик с прогрессом и потоковыми логами.
- **⚡ Локальный умный маршрутизатор и каналы моделей** — Потоковая SSE-трансляция между 4 протоколами (Anthropic Messages / OpenAI Completions / OpenAI Responses / Google Gemini), коррекция запросов и автопереключение (Failover) с 3-состояным предохранителем. Встроен только официальный канал ClawPanel (`claw.qt.cool` — вход в один клик без API-ключа), полная свобода подключения любых сторонних или локальных моделей.
- **🧩 Общие активы и атомарный откат** — Кросс-инструментальная матрица MCP-серверов, редактор глобальных Prompts с выбором инструмента, центр Skills (локальный поиск / GitHub / импорт ZIP / раздача по инструментам), а также автоматические SHA-256 снимки перед каждой записью с побайтовым откатом.
- **📊 Дашборд трафика и затрат + полноэкранный браузер сессий** — KPI за разные периоды и процент попаданий в кэш, мгновенная конвертация USD/CNY, рейтинги по инструментам/моделям/каналам, настраиваемый прайс моделей, единый поиск по истории сессий с рендерингом Markdown и возобновлением в терминале в один клик.
- **🎨 8 официальных студийных тем и 4 макета навигации** — На базе дизайн-языка XinTian Claw: Warm Paper Ink, Minimal Precision, Pure Native (плавающий остров), Midnight Command, Forest Pine, Swiss Poster (верхняя панель), Star Workshop и Warm Coffee (компактный Dock) с импортом/экспортом `.clawtheme.json`.
- **🖥️ Кроссплатформенный двойной рантайм (без дрейфа)** — Десктоп (Rust + Tauri v2, быстрое переключение в трее и лёгкий режим) и Headless Web (Node.js + `node:sqlite` для Linux-серверов / ARM64 / Docker) разделяют все 84/84 командных контракта и SQLite WAL.

### 🌐 Аккаунт сайта и официальные модели

[claw.qt.cool](https://claw.qt.cool) — официальный сайт ClawPanel. Подключив аккаунт сайта, вы можете использовать **официальные модели** во встроенном помощнике и каждом движке без собственного API-ключа. Кредиты, использование и награды за приглашения управляются на сайте. Ваши ключи и локальная конфигурация остаются независимыми и переключаются в любой момент; вход можно пропустить и продолжать пользоваться своим ключом.

### 🔥 Поддержка плат разработки / Встраиваемых устройств

- **Orange Pi / Raspberry Pi / RK3588** — `npm run serve` для запуска
- **Docker ARM64** — `docker run ghcr.io/qingchencloud/openclaw:latest`
- **Armbian / Debian / Ubuntu Server** — Автоопределение архитектуры
- Rust / Tauri / GUI не нужны. Базовый Web требует **Node.js 18+**; для проверки всех движков рекомендуется Node.js 24.16.0+ (24.x). OpenClaw проверяется по требованию `engines.node` установленной версии.

## 🖼️ Обзор интерфейса v1.0.0

<p align="center">
  <a href="docs/v1-apps-paper.png"><img src="docs/v1-apps-paper.png" width="880" alt="AI-верстак · Тёплая бумага (светлая тема по умолчанию)"></a>
</p>
<p align="center"><strong>AI-верстак · Тёплая бумага (светлая тема по умолчанию)</strong> — <sub>Единое управление 28 AI-инструментами и 5 движками со статусом локального маршрутизатора и фильтрацией.</sub></p>

<table>
  <tr>
    <td width="50%" align="center">
      <a href="docs/v1-apps-dark.png"><img src="docs/v1-apps-dark.png" alt="AI-верстак · Минималистичная точность (тёмная тема + панель)"></a><br>
      <strong>AI-верстак · Минималистичная точность (тёмная тема + панель)</strong><br>
      <sub>Выдвижная панель настроек в тёмной теме для выбора режима маршрутизации, провайдера и моделей.</sub>
    </td>
    <td width="50%" align="center">
      <a href="docs/v1-router.png"><img src="docs/v1-router.png" alt="Локальный умный роутер и пул провайдеров"></a><br>
      <strong>Локальный умный роутер и пул провайдеров</strong><br>
      <sub>Статус 4-протокольного SSE-прокси, официальный канал ClawPanel, задержки и балансы провайдеров.</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <a href="docs/v1-assets-prompts.png"><img src="docs/v1-assets-prompts.png" alt="Общие активы · Глобальные Prompts"></a><br>
      <strong>Общие активы · Глобальные Prompts</strong><br>
      <sub>Панель выбора инструментов с официальными иконками, статус файла правил и активация пресетов в один клик.</sub>
    </td>
    <td width="50%" align="center">
      <a href="docs/v1-activity.png"><img src="docs/v1-activity.png" alt="Мониторинг трафика и расходов"></a><br>
      <strong>Мониторинг трафика и расходов</strong><br>
      <sub>5 карточек KPI, попадания в кэш, 14-дневный SVG-график и разбивка по инструментам, моделям и каналам.</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <a href="docs/v1-sessions.png"><img src="docs/v1-sessions.png" alt="Полноэкранный обозреватель сессий"></a><br>
      <strong>Полноэкранный обозреватель сессий</strong><br>
      <sub>Фильтры по инструментам с иконками, рендеринг Markdown-диалогов и быстрое восстановление в терминале.</sub>
    </td>
    <td width="50%" align="center">
      <a href="docs/v1-themes.png"><img src="docs/v1-themes.png" alt="8 официальных тем и 4 макета"></a><br>
      <strong>8 официальных тем и 4 макета</strong><br>
      <sub>Двухколоночные настройки с 8 миниатюрами тем и импортом/экспортом `.clawtheme.json`.</sub>
    </td>
  </tr>
</table>

## Сообщество

Сообщество увлечённых разработчиков и пользователей AI-агентов — присоединяйтесь!

<p align="center">
  <a href="https://discord.gg/U9AttmsNHh"><strong>Discord</strong></a>
  &nbsp;·&nbsp;
  <a href="https://t.me/clawpanel"><strong>Telegram</strong></a>
  &nbsp;·&nbsp;
  <a href="https://github.com/qingchencloud/clawpanel/discussions"><strong>Discussions</strong></a>
  &nbsp;·&nbsp;
  <a href="https://github.com/qingchencloud/clawpanel/issues/new"><strong>Сообщить об Issue</strong></a>
</p>

## 🧩 Консоли глубокого управления движками

Нажмите на карточку управляемого движка на рабочем столе ИИ, чтобы открыть его выделенную консоль:

- **🤖 ИИ-ассистент (Новый)** — Встроенный ИИ-ассистент, 4 режима + 8 инструментов + интерактивный Q&A
- **🧩 Мульти-движковая архитектура** — Поддержка OpenClaw, Hermes Agent, DeepSeek Harness, OpenCode и экспериментального Pi, свободное переключение и независимое управление
- **🤖 Чат Hermes Agent** — Встроенный интерфейс чата Hermes Agent, визуализация вызовов инструментов, доступ к файлам, SSE стриминг
- **🖼️ Распознавание изображений** — Вставьте скриншот или перетащите изображение, ИИ автоматически анализирует
- **Панель мониторинга** — Обзор системы, мониторинг сервисов в реальном времени
- **Управление сервисами** — Запуск/остановка OpenClaw / Hermes Gateway, обнаружение версии и обновление
- **Настройка моделей** — Управление несколькими провайдерами, пакетное тестирование подключения, сортировка перетаскиванием
- **Настройка Gateway** — Порт, область доступа, токен аутентификации, Tailscale
- **Каналы сообщений** — Единое управление Telegram, Discord, Feishu, DingTalk, QQ
- **Коммуникация и автоматизация** — Настройки сообщений, рассылка, Webhooks, утверждение выполнения
- **Аналитика использования** — Использование токенов, расходы API, рейтинги моделей/провайдеров
- **Управление агентами** — CRUD агентов, редактирование идентичности, управление workspace
- **Чат** — Потоковая передача, рендеринг Markdown, управление сессиями
- **Запланированные задачи** — Выполнение по расписанию Cron, многоканальная доставка
- **Просмотр логов** — Логи в реальном времени из нескольких источников и поиск
- **Управление памятью** — Просмотр/редактирование файлов памяти, экспорт ZIP, переключение агентов
- **Расширения** — Управление туннелями cftunnel, мониторинг ClawApp
- **О программе** — Информация о версии, ссылки сообщества, связанные проекты

## Скачать и установить

Перейдите в [официальный центр загрузки](https://claw.qt.cool/download) за последней версией. GitHub Releases остается резервным вариантом:

| Платформа | Установщик |
|----------|-----------|
| **Windows** | `.exe` (рекомендуется) или `.msi` |
| **macOS Apple Silicon** | `.dmg` (aarch64) |
| **macOS Intel** | `.dmg` (x64) |
| **Linux** | `.AppImage` / `.deb` / `.rpm` |

### Linux сервер (Web-версия)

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

## Быстрый старт

1. **Начальная настройка** — При первом запуске автоопределение Node.js, Git, OpenClaw. Установка одним кликом при необходимости
2. **Настройка моделей** — Добавить провайдеров ИИ (DeepSeek, OpenAI, Ollama и др.) и протестировать подключение
3. **Запуск Gateway** — Перейти в Управление сервисами, нажать «Запустить». Зелёный статус = готово
4. **Начать чат** — Перейти в Чат, выбрать модель и начать разговор

## Техническая архитектура

| Уровень | Технология | Описание |
|---------|-----------|----------|
| Frontend | Vanilla JS + Vite 6 | Без фреймворков, лёгкий |
| Backend Десктоп | Rust + Tauri v2 + axum + rusqlite | Нативная скорость, переключение в трее, 4-протокольный роутер |
| Backend Web | Node.js Headless + `node:sqlite` | Без GUI, паритет 84/84 команд (Linux / ARM64 / Docker) |
| Темы и макеты | Pure CSS (CSS Variables) + `claw-ui-pack-v1` | 8 официальных тем + 4 макета, поддержка `.clawtheme.json` |

## Сборка из исходного кода

```bash
git clone https://github.com/qingchencloud/clawpanel.git
cd clawpanel && npm install

# Десктоп (требуется Rust + Tauri v2)
npm run tauri dev        # Разработка
npm run tauri build      # Продакшн

# Только Web (без Rust)
npm run dev              # Hot reload
npm run build && npm run serve  # Продакшн
```

## Связанные проекты

| Проект | Описание |
|--------|----------|
| [OpenClaw](https://github.com/1186258278/OpenClawChineseTranslation) | Фреймворк AI-агентов |
| [ClawApp](https://github.com/qingchencloud/clawapp) | Кроссплатформенный мобильный чат |
| [cftunnel](https://github.com/qingchencloud/cftunnel) | Инструмент Cloudflare Tunnel |

## Вклад

Issues и Pull Requests приветствуются. См. [CONTRIBUTING.md](CONTRIBUTING.md).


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

## Лицензия

[AGPL-3.0](LICENSE). Для коммерческого использования обращайтесь за коммерческой лицензией.

© 2026 QingchenCloud | [claw.qt.cool](https://claw.qt.cool)
