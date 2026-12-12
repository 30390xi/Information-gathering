# 开放接口

给自家平台调用：读取项目、舆情、统计和舆情简报，或把采购的数据推送进来。

- 地址：`http://服务器:8788/open/v1`
- 鉴权：请求头 `Authorization: Bearer <API Key>`（也可以用 `X-API-Key: <API Key>`）。密钥在后台「开放接口」页创建，只在创建时显示一次。
- 权限：`read`（读取）、`ingest`（推送）；可限定可见项目，不限定时包括以后新建的项目。
- 限流：每个密钥每分钟 120 次，超出返回 429 和 `Retry-After`。
- 时间一律是 ISO 8601（UTC），例如 `2026-12-04T06:30:00.000Z`。
- OpenAPI 描述：`GET /open/v1/openapi.json`（不需要密钥）。

错误格式：

```json
{ "error": { "code": "unauthorized", "message": "缺少或无效的 API Key（Authorization: Bearer yq_...）" } }
```

| code | HTTP | 含义 |
|---|---|---|
| `unauthorized` | 401 | 没带密钥、密钥错误或已停用 |
| `forbidden` | 403 | 密钥没有这项权限，或不能写入这个项目 |
| `not_found` | 404 | 项目或条目不存在，或不在密钥的可见范围 |
| `bad_request` | 400 | 参数错误 |
| `rate_limited` | 429 | 请求过于频繁 |

## 读取

### `GET /projects`

```json
{
  "data": [
    {
      "id": 1,
      "name": "九寨沟",
      "description": "九寨沟风景名胜区，四川阿坝州",
      "keywords": ["九寨沟", "九寨沟景区"],
      "enabled": true,
      "intervalHours": 5,
      "lastRunAt": "2026-12-04T06:30:00.000Z",
      "nextRunAt": "2026-12-04T11:30:00.000Z",
      "stats": { "total": 812, "last24h": 36, "week": { "positive": 41, "neutral": 120, "negative": 7, "pending": 3, "highRisk": 1 } }
    }
  ]
}
```

### `GET /mentions` 与 `GET /projects/{id}/mentions`

舆情列表。`/mentions` 可以跨项目（用 `project_id` 限定），适合增量同步。

| 参数 | 说明 |
|---|---|
| `project_id` | 只看某个项目（仅 `/mentions`） |
| `updated_since` | 增量同步：返回 `updatedAt` 晚于此时间的记录，按 `updatedAt` 升序 |
| `days` / `since` / `until` | 按发布时间筛选 |
| `sentiment` | `positive` / `neutral` / `negative` / `pending` |
| `platform` | `news` / `weibo` / `wechat`（公众号）/ `douyin` / `xhs` / `video` / `review`（点评）/ `complaint`（投诉）/ `web` / `forum` / `other` |
| `risk` | `none` / `low` / `medium` / `high` |
| `relevance` | 默认 `relevant`（只要相关的）；`irrelevant` 只要不相关的；`all` 全部 |
| `q` | 标题、摘要、来源模糊搜索 |
| `fold` | `1` 折叠转载（同项目同标题只返回一条） |
| `page` / `page_size` | 分页，`page_size` 最大 200，默认 50 |

返回：

```json
{
  "data": [
    {
      "id": 2031,
      "projectId": 1,
      "projectName": "九寨沟",
      "title": "九寨沟景区发生游客肢体冲突，警方通报",
      "url": "https://sc.cnr.cn/scpd/jdt/20261104/t20261104_527862091.shtml",
      "summary": "11月2日，四川九寨沟景区内发生一起游客肢体冲突事件……",
      "platform": "news",
      "platformName": "新闻",
      "source": "四川主流媒体",
      "siteName": "央广网四川频道",
      "author": null,
      "publishedAt": "2026-11-04T07:59:00.000Z",
      "collectedAt": "2026-12-04T06:31:12.000Z",
      "updatedAt": "2026-12-04T06:32:40.000Z",
      "relevant": true,
      "score": 1,
      "sentiment": "negative",
      "sentimentText": "差评",
      "category": "安全事故",
      "risk": "high",
      "publisher": "media",
      "aiSummary": "景区观景台附近发生游客冲突，警方已依法处置",
      "aiReason": "涉及治安事件，主流媒体报道",
      "aiStatus": "done",
      "manualScore": null,
      "terms": ["九寨沟"],
      "metrics": {},
      "spread": { "reads": 0, "likes": 0, "comments": 0, "shares": 0, "collects": 0, "interactions": 0, "reprints": 2 },
      "region": null,
      "regions": [],
      "media": null,
      "mediaLevel": null,
      "genre": "消息",
      "section": null,
      "riskTags": ["旅游安全"],
      "heavy": false,
      "level": "l3",
      "dupCount": 2,
      "deleted": false
    }
  ],
  "total": 1,
  "page": 1,
  "pageSize": 50
}
```

字段说明：

- `score` / `sentiment` 以人工校正为准，没有校正时是 AI 结论；还没研判时为 `null`，`aiStatus` 为 `pending`。
- `relevant` 为 `false` 表示 AI 或人工判定与项目无关（默认不返回这类记录）。
- `metrics` 是互动量（`likes`、`comments`、`shares`、`views`、`collects`），只有部分平台有；携程点评等还有 `rating`：游客自己打的分（1–5，可能有半分）。
- `dupCount` 是同项目里同标题的其它转载数。
- `spread` 是统一口径的传播数据（平台没有的为 0）：`reads` 阅读 / 曝光 / 播放量，`interactions` 互动量（转发 + 评论 + 收藏，默认含点赞，按「西藏专项设置」的口径），`reprints` 全网同标题转载数。
- 西藏专项的标注：`region` 主要归属地市（`拉萨`、`日喀则`、`昌都`、`林芝`、`山南`、`那曲`、`阿里`，说西藏整体或涉及多个地市时为 `全域`，没提到西藏为 `null`），`regions` 提到的全部地市；`media` 发布媒体（官方媒体库里的名称，例如 `人民日报`），`mediaLevel` 为 `central` / `regional` / `gov` / `other`；`genre` 体裁；`section` 版面（数字报）；`riskTags` 命中的风险子类；`heavy` 是否重磅稿件。
- `level` 舆情等级：`l1` Ⅰ级·重大扩散、`l2` Ⅱ级·区内突发、`l3` Ⅲ级·潜在风险、`l4` Ⅳ级·服务诉求、`positive` 正面典型；中性和待研判为 `null`。
- 列表接口支持按这些标注筛选：`region`（地市或 `全域`）、`media`（媒体名，`*` = 任一官方媒体）、`level`、`heavy=1`。

### `GET /mentions/{id}`

单条详情，比列表多一个 `content`（抽取的正文，没有时为空字符串）。

### `GET /projects/{id}/stats?days=30`

情感分布、每日趋势（按北京时间的日期）、平台、来源、类别统计：

```json
{
  "data": {
    "days": 30,
    "total": 230,
    "relevant": 212,
    "irrelevant": 18,
    "labels": { "positive": 41, "neutral": 150, "negative": 18, "pending": 3 },
    "avgScore": 3.21,
    "daily": [{ "day": "2026-11-05", "positive": 2, "neutral": 6, "negative": 1, "pending": 0 }],
    "platforms": [{ "platform": "news", "count": 120, "negative": 9 }],
    "sources": [{ "sourceId": "so360", "sourceName": "360 新闻", "count": 80, "negative": 3 }],
    "categories": [{ "category": "新闻资讯", "count": 90, "negative": 2 }],
    "risks": { "high": 1, "medium": 6 }
  }
}
```

## 增量同步的推荐做法

1. 第一次全量：`GET /mentions?updated_since=1970-01-01T00:00:00Z&page_size=200`，逐页拉完；
2. 记下拿到的最大 `updatedAt`；
3. 之后每隔几分钟到一小时调用一次 `GET /mentions?updated_since=<上次的最大 updatedAt>&page_size=200`，按 `id` 更新本地记录（新增或覆盖）。

AI 研判完成、人工校正分数或备注、在后台删除或恢复时，记录的 `updatedAt` 都会更新；只改已读状态不会。

带 `updated_since` 时默认返回**所有**变化，包括被判为不相关（`relevant: false`）和被删除（`deleted: true`）的记录，方便调用方把本地记录同步删掉；如果只想要相关的，显式加 `relevance=relevant`。

## 舆情简报

日报、周报：按日 / 按周汇总声量变化、核心负面事件 Top 3、高频槽点（排队、票务、服务……）和应对建议。后台按设置定时生成（默认每天 8 点出前一天的汇总日报、每周一 9 点出上周的周报），也可以通过接口按需生成。

统计按内容发布时间、北京时间的自然日；对比的上一期是前一日 / 前一周的同样时段。限定了项目的密钥只能看到、生成这些项目的简报，看不到全部项目的汇总简报。

### `GET /briefs`

参数：`project_id`、`scope`（`all` 汇总简报 / `project` 项目简报）、`period`（`daily` / `weekly`）、`page`、`page_size`（默认 20，最多 100）。新的在前，只返回摘要：

```json
{
  "data": [
    {
      "id": 12,
      "scope": "all",
      "projectId": null,
      "projectName": null,
      "period": "daily",
      "periodText": "日报",
      "title": "舆情日报 · 12月4日",
      "status": "ready",
      "trigger": "schedule",
      "endDay": "2026-12-04",
      "windowStart": "2026-12-03T16:00:00.000Z",
      "windowEnd": "2026-12-04T16:00:00.000Z",
      "partial": false,
      "headline": "全部 3 个项目声量 26 条，较前一日上升 100%；差评 11 条，观光车排队问题需重点关注。",
      "current": { "total": 26, "positive": 4, "neutral": 10, "negative": 11, "pending": 1, "highRisk": 3, "mediumRisk": 5, "avgScore": 2.7 },
      "previous": { "total": 13, "positive": 1, "neutral": 9, "negative": 2, "pending": 1, "highRisk": 0, "mediumRisk": 1, "avgScore": 3.0 },
      "url": "http://10.0.0.8:8788/#/briefs/12"
    }
  ],
  "total": 1,
  "page": 1,
  "pageSize": 20
}
```

- `status`：`generating` 生成中 / `ready` 已生成 / `failed` 失败（看 `error`）；`trigger`：`manual` 手动 / `schedule` 定时 / `api` 接口。
- `partial`：统计区间还没结束（例如「今天截至现在」）。
- `url`：后台查看地址，在「系统设置 → 推送与预警」填了系统访问地址时才有。

### `GET /briefs/latest`

最新一份已生成的简报（按统计日期），参数同上，例如 `GET /briefs/latest?scope=all&period=daily`。加 `format=markdown` 直接返回 Markdown（`text/markdown`），`format=text` 返回纯文本，方便直接展示或转发。

### `GET /briefs/{id}`

简报全文，同样支持 `format=markdown` / `format=text`。在摘要字段之外：

| 字段 | 说明 |
|---|---|
| `overview` | 总体研判，2–3 句 |
| `compareText` | 对比的是「前一日」「前一周」，统计区间没结束时是「前一日同时段」等 |
| `projects` | 汇总简报：各景区本期和上期的声量与情感（`current` / `previous`），按声量排序 |
| `events` | 核心负面事件，最多 3 个：`title`、`projectName`、`summary`、`level`（`high` / `medium` / `low`）、`suggestion`、`count`（涉及条数，含转载）、`refs`（原文的标题、链接、来源、发布时间） |
| `complaints` | 高频槽点：差评按类别归类，`category`、`count`、`previous`（上期）、`share`（占本期差评的比例）、`points`（游客具体在抱怨什么）、`refs` |
| `suggestions` | 应对建议 |
| `platforms`、`daily` | 平台分布；周报的每日分布 |
| `writer` | `ai` = 大模型撰写；`rule` = 没配 AI 或调用失败时按规则生成（数字相同，事件归纳与建议较简单），原因见 `aiNote` |
| `markdown`、`text` | Markdown 全文；纯文本版 |

核心负面事件由系统先把同一篇报道的转载归并成组、按风险和传播量排序，再交给模型合并成事件；模型只能引用这些候选，原文链接由系统附上。

### `POST /briefs`

按需生成。要调大模型，每个密钥每分钟最多 10 次。

```json
{ "period": "weekly", "projectId": 1, "endDay": "2026-12-06", "wait": true, "push": false }
```

- `period`：`daily`（默认）或 `weekly`；
- `projectId`：不传 = 全部项目的汇总简报（需要不限项目的密钥）；
- `endDay`：统计的最后一天（北京时间 `YYYY-MM-DD`），默认今天。日报统计这一天，周报统计截至这一天的 7 天；包含今天时统计到现在为止；
- `wait`：`true` 时等生成完再返回（通常几秒到半分钟，最多等 2 分钟）；否则立即返回 202 和 `status: "generating"`，之后用 `GET /briefs/{id}` 取结果；
- `push`：`true` 时生成后按后台配置的推送规则推送到群。

返回 `{ "data": <与 GET /briefs/{id} 相同> }`。

### 推送到自家平台（Webhook）

在「系统设置 → 推送与预警」添加「自定义 Webhook」渠道后，按推送规则生成的简报会 POST 到你的地址：

```http
POST <你的地址>
Content-Type: application/json
X-Yuqing-Event: brief.ready
X-Yuqing-Signature: sha256=<HMAC-SHA256(签名密钥, 请求体) 的十六进制>

{ "event": "brief.ready", "sentAt": "2026-12-05T00:01:02.000Z", "brief": { ...与 GET /briefs/{id} 的 data 相同 } }
```

渠道勾选了「系统预警」时，还会收到实时预警（微博 Cookie 失效或快到期、信息源连续失败、本机采集器离线、采集器的平台登录失效），请求头和签名方式相同：

```json
{
  "event": "alert.opened",
  "sentAt": "2026-12-05T10:43:30.000Z",
  "alert": {
    "id": 7,
    "kind": "source_failing",
    "target": "so360",
    "level": "warning",
    "status": "open",
    "title": "信息源「360 新闻」连续失败 3 次",
    "detail": "最近一次的错误：HTTP 503 Service Unavailable",
    "openedAt": "2026-12-05T10:43:30.000Z",
    "resolvedAt": null,
    "path": "/sources/so360",
    "link": "http://10.0.0.8:8788/#/sources/so360"
  }
}
```

- `event`：`alert.opened` 出现（或从提醒升级为预警）、`alert.repeat` 一直没恢复按间隔再提醒、`alert.resolved` 已恢复、`alert.test` 后台点「发送测试预警」；
- `kind`：`weibo_invalid` 微博 Cookie 失效、`weibo_expiring` 微博 Cookie 快到期或已过期、`source_failing` 信息源连续失败（`target` 是信息源 id）、`collector_offline` 本机采集器离线（`target` 是采集器的本机编号，旧版脚本为空）、`collector_site` 采集器的平台登录失效或出现验证码（`target` 是「本机编号:平台」，例如 `c-1a2b…:douyin`；旧版脚本只有平台 `douyin` / `xhs` / `heimao` / `ctrip`）；
- `level`：`critical` 已经影响采集、`warning` 需要留意。同一个问题（`kind` + `target`）从出现到恢复是同一个 `id`。

在后台点渠道的「测试」时发送 `{ "event": "ping", "sentAt": "...", "message": "..." }`。返回 2xx 即视为成功；超时 15 秒。没填签名密钥时不带 `X-Yuqing-Signature`。校验签名（Node.js）：

```js
import { createHmac, timingSafeEqual } from "node:crypto";

function verify(rawBody, header, secret) {
  const expected = Buffer.from("sha256=" + createHmac("sha256", secret).update(rawBody).digest("hex"));
  const got = Buffer.from(header ?? "");
  return got.length === expected.length && timingSafeEqual(got, expected);
}
```

## 推送

### `POST /open/v1/ingest`（需要 `ingest` 权限）

采购的数据服务、本机采集器把内容写进系统。写入后会对所有用到该信息源的项目做关键词匹配，命中的进入 AI 研判。

```json
{
  "source": "push",
  "projectId": 1,
  "query": "九寨沟",
  "items": [
    {
      "url": "https://example.com/post/123",
      "title": "九寨沟排队三小时",
      "summary": "国庆去九寨沟……",
      "content": "可选，正文",
      "author": "游客小王",
      "siteName": "某论坛",
      "publishedAt": "2026-12-03T10:00:00+08:00",
      "platform": "forum",
      "metrics": { "likes": 120, "comments": 8 },
      "comments": [{ "text": "排队排了三个小时", "likes": 2300, "author": "游客A", "ip": "四川" }]
    }
  ]
}
```

- `source`：信息源 id，默认 `push`（内置的「接口推送」源）；也可以是 `douyin`、`xhs`、`heimao`（黑猫投诉）、`ctrip`（携程点评）或自己建的信息源。
- `projectId`：可选。指定时对这个项目按「信任模式」收录（标题里没写出主体词也收，交给 AI 判断相关性），其它项目照常按关键词匹配。`source` 为 `ctrip` 时内容来自这个项目自己的景点页，对这个项目不看关键词、限定词和排除词，直接收录（黑名单照常生效），`query` 填景点名。
- `items`：单次最多 200 条；`url` 和 `title` 必填，`publishedAt` 可以是 ISO 时间或 Unix 时间戳。
- `platform`：`news`、`weibo`、`wechat`（公众号）、`douyin`、`xhs`、`video`、`review`（点评）、`complaint`（投诉）、`web`、`forum`、`other`；不填时用信息源的平台，`mp.weixin.qq.com` 的文章自动归到 `wechat`。
- `metrics.rating`：点评的游客打分（1–5），AI 研判时会参考；超出这个范围的丢掉。
- `comments`：可选，热门评论（最多 20 条，每条 300 字以内），AI 研判时会参考。再次推送同一条并带了评论时换成新的。

返回：

```json
{ "data": { "accepted": 1, "rejected": 0, "inserted": 1, "matched": 1, "blocked": 0 } }
```

`blocked` 是被作者 / 域名黑名单拦下的条数：命中全局黑名单的直接丢弃（不入库），命中项目黑名单的不收进那个项目。

### 本机采集器的身份

采集器可以有多台（每台电脑一个，桌面版或命令行脚本）。每台第一次运行时生成一个本机编号（`c-` 开头），随请求带上，系统据此分开记录每台的在线状态、负责的平台和各平台的登录状态：

- 所有请求带请求头 `X-Collector-Id: <本机编号>`；
- 取任务、测试连接时另外带查询参数 `collector=<本机编号>&name=<电脑名称>&sites=douyin,xhs`（`sites` 是这台负责的平台，几台电脑分工时各采各的）。

不带编号的请求（旧版脚本）都记在同一台「旧版采集器」上，负责全部平台。

### `GET /open/v1/collector/hello`（需要 `ingest` 权限）

采集器的「测试连接」：地址对不对、密钥能不能用，顺便登记这台采集器。

```json
{ "data": { "ok": true, "name": "舆情系统", "version": "2.3.0", "keyName": "本机采集器安装包（Windows，12-11 20:30）", "projects": 3, "tasks": 7, "sites": { "douyin": 12, "xhs": 12, "heimao": 12, "ctrip": 2 }, "serverTime": "2026-12-11T12:30:00.000Z" } }
```

`sites` 是各平台要采的搜索词 / 景点页个数（这个密钥能看到的项目）。

### `GET /open/v1/collector/tasks`（需要 `ingest` 权限）

本机采集器用：列出每个启用的项目要做的事，以及后台设置的采集方式。抖音、小红书、黑猫投诉按 `queries` 搜索；携程点评打开 `pages` 里的景点页（项目设置里没填景点页就没有这个任务）。带了 `sites` 参数时只返回这几个平台的任务。

```json
{
  "data": [
    { "site": "douyin", "sourceId": "douyin", "projectId": 1, "projectName": "九寨沟", "queries": ["九寨沟", "九寨沟 门票"], "options": { "sort": "latest", "within": 7, "comments": 0 } },
    { "site": "ctrip", "sourceId": "ctrip", "projectId": 1, "projectName": "九寨沟", "queries": [], "pages": ["https://you.ctrip.com/sight/jiuzhaigou25/1452.html"], "options": { "sort": "latest", "within": 7, "comments": 0, "lowOnly": true } },
    { "site": "heimao", "sourceId": "heimao", "projectId": 1, "projectName": "九寨沟", "queries": ["九寨沟", "九寨沟 门票"], "options": { "sort": "latest", "within": 180, "comments": 0 } }
  ]
}
```

- `options.sort`：`latest` 最新发布、`general` 综合；`options.within`：只要多少天内发布的（`1`、`7`、`180`，`0` 不限；黑猫投诉默认 `180`）；`options.comments`：每条新内容带回几条热门评论（`0` 不抓，只用于抖音、小红书）；`options.lowOnly`：携程只回传 3 分及以下的中差评。
- 旧版采集器只认识 `douyin`、`xhs`，会跳过其它任务。

### `POST /open/v1/collector/unseen`（需要 `ingest` 权限）

本机采集器用：这些链接里哪些还没入库（只给新内容打开详情页抓评论）。

```json
{ "urls": ["https://www.douyin.com/video/1", "https://www.douyin.com/video/2"] }
```

返回 `{ "data": { "unseen": ["https://www.douyin.com/video/2"] } }`，单次最多 200 个链接。

### `POST /open/v1/collector/heartbeat`（需要 `ingest` 权限）

本机采集器心跳。新版采集器每 10 分钟发一次（采集中也照常发），系统据此判断每台采集器是否在线，离线或平台登录失效时推送实时预警。自己写的采集程序也可以调用。

```json
{
  "collectorId": "c-1a2b3c4d5e6f7a8b9c0d",
  "name": "办公室电脑",
  "version": "2.3.0",
  "os": "windows",
  "kind": "app",
  "enabledSites": ["douyin", "xhs"],
  "intervalMinutes": 10,
  "sites": { "douyin": { "ok": false, "error": "登录已失效", "at": "2026-12-05T10:43:00Z" }, "xhs": { "ok": true } },
  "running": false,
  "paused": false,
  "nextRunAt": "2026-12-05T15:40:00Z"
}
```

- `collectorId`、`name`、`version`、`os`（`windows` / `mac` / `linux`）、`kind`（`app` 桌面版 / `cli` 命令行）、`enabledSites`（这台负责的平台）：都可以不带（旧版脚本只带后两项）；
- `intervalMinutes`：心跳间隔（分钟）。超过 3 个间隔、且超过预警规则里设置的分钟数（默认 30）没收到心跳，就判为离线；
- `sites`：各平台最近一次采集的状态，`ok: false` 时推送「本机采集器「办公室电脑」：抖音登录已失效」之类的提醒；没带的平台保持上次的状态；
- `running`、`paused`、`nextRunAt`：采集器的运行状态，显示在后台「本机采集器」页。

返回：

```json
{ "data": { "ok": true, "serverTime": "2026-12-05T10:43:01.000Z", "heartbeatAt": "2026-12-05T10:43:01.000Z", "collectorId": "c-1a2b3c4d5e6f7a8b9c0d" } }
```
