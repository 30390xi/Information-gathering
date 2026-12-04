<div align="center">
  <img src="docs/logo.svg" alt="Logo" width="88" height="88" />
  <h1>信息雷达 · Information Gathering</h1>
  <p><strong>自定义规则的自托管信息监控：你定义关心什么，它替你盯全网</strong></p>
  <p>可视化规则 · 实时匹配 + 定时主动搜索 · FTS5 全文检索（简繁互通） · AI 相关性判定 · 即时 / 攒批 / 日报推送</p>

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

**信息雷达** 在开源项目 [资源雷达（freebie-radar）](https://github.com/ZiChuanLan/freebie-radar) 的基础上改版而来：原项目擅长把 100 多个信息源的福利、好价、开源项目与新闻采集、分类、推送；本项目在此之上加入了 **「自定义监控任务」**，把「只会蹲羊毛」的采集器变成可以盯任意话题的信息雷达。

一个监控任务 = **规则 + 来源范围 + 主动搜索 + AI 判定 + 通知**：

- **盯一个话题**：比如「`开源` 且 (`数据库` 或 `编译器`)，排除 `招聘`，只看 48 小时内」，所有信息源新入库的内容实时匹配。
- **主动去搜**：库里没有的也能找——按设定频率去 Google / Bing 新闻、Hacker News、GitHub、B 站、微博等搜索关键词，新结果自动入库匹配。
- **少看噪音**：用一句话描述你真正想要的（如「只要新项目发布，不要教程」），AI 给每条命中打分，低分折叠不推送；你标记的「不相关」会成为反例。
- **按你的节奏收**：每个任务独立设置即时推送、定时攒批或每日汇总，支持免打扰时段；推到 Telegram、Webhook 或个人渠道。

---

## 功能

### 信息雷达（本项目新增）

| | 说明 |
|---|---|
| **规则** | 关键词（任一 / 全部 / 排除、整词边界、`*` 前缀）、安全正则、来源（支持 `rss-*`）、分类、形态、标签、域名、语言、发布时效、综合分，任意嵌套且 / 或 / 非 |
| **三种编辑方式** | 简单模式（填关键词即可）、可视化规则构建器、JSON，三者互通；内置常用模板 |
| **统一归一** | 匹配前做简繁转换、全半角、大小写归一：简体关键词能命中繁体原文 |
| **实时匹配** | 任何信息源新入库的内容，都会对所有启用的任务匹配一次 |
| **主动搜索** | Google 新闻（中 / 英）、Bing 新闻、Hacker News、GitHub、B 站、微博，以及「外部检索」里启用的插件；持久化调度、同域名限速、失败指数退避；首次运行只建基线、不刷屏 |
| **命中预览与回填** | 编辑规则时右侧实时显示会命中什么（按天 / 按源分布 + 高亮样例）；保存时可静默回填最近 1 / 7 / 30 天 |
| **命中时间线** | 未读 / 已读 / 不相关 / AI 折叠；同一事件多源报道折叠成一组；命中词高亮映射回原文 |
| **通知** | 即时 / 攒批 / 每日汇总，免打扰顺延、每小时上限、失败重试；Telegram、Webhook（带结构化命中列表）、个人渠道 |
| **AI 相关性判定** | 按任务描述打 0–100 分，低于阈值折叠；失败重试与每日额度；兼容 OpenAI 格式接口 |
| **库内检索** | FTS5 trigram 全文索引，支持 `"短语"`、`-排除`、`title:`，按相关度或时间排序，一键保存为监控任务 |
| **自定义信息源** | 除 RSS 外，新增网页列表（CSS 选择器）与 JSON 接口两种采集方式，可先试抓预览再保存 |
| **两种作用域** | 站级任务（管理员）与个人任务（公开站登录用户，有数量与频率配额、互相隔离） |

### 继承自原项目

- **116 个内置信息源**：LINUX DO、NodeSeek、V2EX、B 站、微博、Epic、Steam、GitHub、Reddit、Bluesky、Telegram 频道等，以及自定义 RSS。
- **内容分类与治理**：6 种内容形态 × 28 个领域分类，统一屏蔽词，AI 语义定级与跨源去重。
- **多路由推送**：按形态 / 分类 / 关键词组合推送路由，即时或攒批，夜间静默。
- **外部检索**：一页搜遍第三方搜索源，结果不入库。
- **零外部依赖**：Node.js 内置 `node:sqlite`，无需 PostgreSQL / Redis，自动迁移，常驻内存约 100 MB。
- **单用户 / 多用户**：`SITE_MODE` 切换自建单用户或公开多用户（OAuth、邀请码、个人 Bot 与 RSS）。

---

## 工作流程

```mermaid
flowchart LR
  S["内置源 / 自定义 RSS / 网页 / JSON 接口"] --> I["清洗 · 去重 · 分类入库"]
  Q["主动搜索（Google / Bing / HN / GitHub / B 站…）"] --> I
  I --> F["全文索引（简繁互通）"]
  F --> M{"监控规则匹配"}
  M -->|命中| A{"AI 相关性判定（可选）"}
  A -->|相关| N["通知：即时 / 攒批 / 日报"]
  A -->|不相关| C["折叠，留作反例"]
  M -->|命中| T["命中时间线"]
```

---

## 快速开始

### Docker Compose（推荐）

```bash
git clone https://github.com/30390xi/Information-gathering.git
cd Information-gathering
cp .env.example .env          # 至少改掉 ADMIN_TOKEN
docker compose up -d --build  # 从源码构建并启动
```

打开 <http://127.0.0.1:8788>，用 `ADMIN_TOKEN` 登录管理区，在侧栏进入 **「信息雷达」**（`#radar`）新建第一个监控任务。

> 注意：要加 `--build` 从本仓库源码构建。上游的 `zichuanlan/freebie-radar` 镜像不包含信息雷达功能。

验证与排障：

```bash
curl http://127.0.0.1:8788/health
docker compose logs -f --tail 50
```

### 源码运行

需要 Node.js ≥ 22.5 和 pnpm 10：

```bash
pnpm install
cp .env.example .env
pnpm build        # 类型检查并构建前端
pnpm start        # 启动服务，默认 http://127.0.0.1:8788
```

开发时 `pnpm dev`（后端热重载）配合 `pnpm dev:web`（前端 Vite）；跑测试用 `pnpm test`。

## 第一个监控任务

1. 进入 **信息雷达 → 新建任务**，填名称和关键词（例如 `开源 数据库`），右侧会实时预览库里已有的命中。
2. 需要搜库外内容时，在 **主动搜索** 勾选 Hacker News、GitHub 等，并设置频率。
3. 可选：打开 **AI 判定**，用一句话描述你想要什么。
4. 在 **通知** 选择即时、攒批或每日汇总，以及推送渠道。
5. 保存。之后的新命中会出现在任务的时间线里，并按设置推送。

规则语法、Webhook 载荷格式和 API 见 [信息雷达文档](docs/radar.md)。

## 环境变量

`.env` 只管进程级配置；AI 模型、推送路由、屏蔽词、监控任务等都在网页里改，重启不丢。

| 变量 | 说明 |
|---|---|
| `ADMIN_TOKEN` | 管理区密码，公网部署必须设强密码 |
| `DATABASE_PATH` | SQLite 路径，默认 `./data/radar.db`（容器内 `/data/radar.db`） |
| `PUSH_CHANNEL` + `TELEGRAM_*` | 设为 `telegram` 并填 Bot Token / Chat ID 才会推送 |
| `AI_BASE_URL` / `AI_API_KEY` / `AI_MODEL` | AI 接口（OpenAI 兼容格式），也可之后在网页里改 |
| `SITE_MODE` | `auto` / `selfhost` / `public`，决定单用户还是多用户 |
| `RADAR_*` | 信息雷达的调度、配额与 AI 额度，见 `.env.example` 的「信息雷达」一节 |
| `SOURCE_CONCURRENCY` | 信息源跨域名并行采集的并发数 |

完整变量表 → [部署与运维](docs/deploy.md#环境变量速查)

## 文档

| | |
|---|---|
| [信息雷达：自定义监控](docs/radar.md) | 监控任务、规则语法、主动搜索、通知与 Webhook、API |
| [能力清单](docs/features.md) | 分类口径、治理流程、外部检索、代码结构 |
| [部署与运维](docs/deploy.md) | 部署方式、环境变量、反向代理、升级备份 |
| [数据源与可达性](docs/data-sources.md) | 内置源清单与实测状态 |
| [多路由推送系统](docs/push.md) | 路由编排、时机策略、去重与静默时段 |
| [AI 语义审核](docs/ai.md) | 审核口径、误判治理 |
| [公开站：登录与个人隔离](docs/accounts.md) | OAuth、邀请码、个人 Bot 与 RSS |
| [公网部署与安全边界](docs/security.md) | 反代、限流、管理域隔离 |
| [变更记录](CHANGELOG.md) | 版本历史 |

---

## 免责与许可

- 本项目仅对公开网页与接口信息进行聚合、筛选与去重，不存储或传播受版权保护的内容；请遵守各目标站点的服务条款并控制合理的抓取频率。
- 基于 [MIT License](LICENSE) 开源，保留原项目版权声明。

### 致谢

- 本项目基于 [ZiChuanLan/freebie-radar](https://github.com/ZiChuanLan/freebie-radar)（MIT）改版，感谢原作者与所有贡献者。
- 外部检索通过 HTTP 调用以下项目的 API，不包含、不修改它们的代码：[SearchGal](https://github.com/Moe-Sakura/SearchGal)（AGPL-3.0）、[PanSou](https://github.com/fish2018/pansou)（MIT）、[SearXNG](https://github.com/searxng/searxng)（AGPL-3.0）。二次分发或改造它们时请遵守各自的许可协议。
