<div align="center">
  <img src="docs/logo.svg" alt="Logo" width="88" height="88" />
  <h1>Information Gathering · 信息雷达</h1>
  <p><strong>Self-hosted, rule-driven information monitoring: you define what matters, it watches the web for you</strong></p>
  <p>Visual rules · Real-time matching + scheduled active search · FTS5 full-text search · AI relevance scoring · Instant / batched / daily notifications</p>

  ---

  <p>
    <a href="README.md">简体中文</a> · <a href="README.en.md">English</a> · <a href="README.ja.md">日本語</a>
  </p>

  <p>
    <img src="https://img.shields.io/badge/Node.js-%E2%89%A522.5-339933?logo=nodedotjs&logoColor=white" alt="Node.js" />
    <img src="https://img.shields.io/badge/SQLite-Built--in-003B57?logo=sqlite&logoColor=white" alt="SQLite" />
    <img src="https://img.shields.io/badge/React-19%20%2B%20Vite-61DAFB?logo=react&logoColor=black" alt="React" />
    <img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="MIT License" />
  </p>
</div>

---

**Information Gathering** is built on top of the open-source [Resource Radar (freebie-radar)](https://github.com/ZiChuanLan/freebie-radar). The original project collects, classifies and pushes freebies, deals, open-source releases and news from 100+ sources. This project adds **custom monitors**, turning a freebie collector into a radar for any topic you care about.

A monitor = **rule + source scope + active search + AI judgement + notifications**:

- **Watch a topic**: e.g. "`open source` AND (`database` OR `compiler`), excluding `hiring`, published within 48 hours". Every newly ingested item from any source is matched in real time.
- **Go search for it**: on a schedule, query Google / Bing News, Hacker News, GitHub, Bilibili, Weibo and more; new results are ingested and matched automatically.
- **Cut the noise**: describe what you actually want in one sentence ("new project releases only, no tutorials"); AI scores every hit, low scores are folded and not pushed, and hits you mark as "not relevant" become counter-examples.
- **On your schedule**: each monitor has its own instant / batched / daily-digest delivery and quiet hours, via Telegram, Webhook or personal channels.

---

## Features

### Monitors (new in this project)

| | |
|---|---|
| **Rules** | Keywords (any / all / exclude, word boundaries, `*` prefix), safe regex, source (`rss-*` supported), category, kind, tag, domain, language, age, score — nested AND / OR / NOT |
| **Three editors** | Simple mode, visual rule builder and raw JSON, fully interchangeable; built-in templates |
| **Normalization** | Traditional→Simplified Chinese, full/half width and case folding before matching |
| **Real-time matching** | Every new item from every source is matched against all enabled monitors |
| **Active search** | Google News (zh/en), Bing News, Hacker News, GitHub, Bilibili, Weibo, plus enabled external-search plugins; persistent scheduling, per-host rate limiting, exponential backoff; the first run only builds a baseline |
| **Preview & backfill** | Live preview of matching items while editing; optional silent backfill of the last 1 / 7 / 30 days |
| **Hit timeline** | Unread / read / not relevant / AI-folded; multi-source coverage of one event is clustered; matched terms highlighted in the original text |
| **Notifications** | Instant / batched / daily, quiet hours, hourly caps, retries; Telegram, Webhook (structured hit list) or personal channels |
| **AI relevance** | 0–100 score against the monitor's description, threshold folding, retries and daily quota; any OpenAI-compatible API |
| **Library search** | FTS5 trigram index with `"phrase"`, `-exclude`, `title:`; sort by relevance or time; save a search as a monitor |
| **Custom sources** | Besides RSS: HTML lists (CSS selectors) and JSON APIs, with a test-fetch preview |
| **Two scopes** | Site monitors (admin) and personal monitors (logged-in users on public sites, isolated, with quotas) |

### Inherited from the original project

- **116 built-in sources** (developer communities, game stores, GitHub, Reddit, Bluesky, Telegram channels…) plus custom RSS.
- **Classification & governance**: 6 content kinds × 28 categories, unified blocklist, AI grading and cross-source dedup.
- **Multi-route push**, **external search** (results never stored), **zero external DB** (built-in `node:sqlite`, ~100 MB RAM), **single-user or multi-user** via `SITE_MODE`.

---

## Quick start

### Docker Compose (recommended)

```bash
git clone https://github.com/30390xi/Information-gathering.git
cd Information-gathering
cp .env.example .env          # at least change ADMIN_TOKEN
docker compose up -d --build  # build from source and start
```

Open <http://127.0.0.1:8788>, sign in to the admin area with `ADMIN_TOKEN`, and open **Radar** (`#radar`) in the sidebar to create your first monitor.

> Use `--build`: the upstream `zichuanlan/freebie-radar` image does not include the monitor features.

### From source

Requires Node.js ≥ 22.5 and pnpm 10:

```bash
pnpm install
cp .env.example .env
pnpm build        # type-check and build the frontend
pnpm start        # http://127.0.0.1:8788 by default
```

For development run `pnpm dev` (backend watch) with `pnpm dev:web` (Vite); run tests with `pnpm test`.

## Documentation

Rule syntax, webhook payloads and the API are documented in [docs/radar.md](docs/radar.md). See also [features](docs/features.md), [deployment](docs/deploy.md), [data sources](docs/data-sources.md), [push routing](docs/push.md), [accounts](docs/accounts.md), [security](docs/security.md) and the [changelog](CHANGELOG.md) (most docs are in Chinese).

---

## License & credits

- Only public web pages and APIs are aggregated; please respect each site's terms of service and keep crawl rates reasonable.
- Released under the [MIT License](LICENSE), keeping the original copyright notice.
- Based on [ZiChuanLan/freebie-radar](https://github.com/ZiChuanLan/freebie-radar) (MIT) — thanks to the original author and contributors.
- External search calls the APIs of [SearchGal](https://github.com/Moe-Sakura/SearchGal) (AGPL-3.0), [PanSou](https://github.com/fish2018/pansou) (MIT) and [SearXNG](https://github.com/searxng/searxng) (AGPL-3.0) over HTTP without including their code.
