# 开放接口

给自家平台调用：读取项目、舆情、统计，或把采购的数据推送进来。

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
| `platform` | `news` / `weibo` / `douyin` / `xhs` / `video` / `web` / `forum` / `other` |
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
- `metrics` 是互动量（`likes`、`comments`、`shares`、`views`、`collects`），只有部分平台有。
- `dupCount` 是同项目里同标题的其它转载数。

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
      "metrics": { "likes": 120, "comments": 8 }
    }
  ]
}
```

- `source`：信息源 id，默认 `push`（内置的「接口推送」源）；也可以是 `douyin`、`xhs` 或自己建的信息源。
- `projectId`：可选。指定时对这个项目按「信任模式」收录（标题里没写出主体词也收，交给 AI 判断相关性），其它项目照常按关键词匹配。
- `items`：单次最多 200 条；`url` 和 `title` 必填，`publishedAt` 可以是 ISO 时间或 Unix 时间戳。

返回：

```json
{ "data": { "accepted": 1, "rejected": 0, "inserted": 1, "matched": 1 } }
```

### `GET /open/v1/collector/tasks`（需要 `ingest` 权限）

本机采集器用：列出每个启用的项目在抖音、小红书上要搜的词。

```json
{ "data": [{ "site": "douyin", "sourceId": "douyin", "projectId": 1, "projectName": "九寨沟", "queries": ["九寨沟", "九寨沟 门票"] }] }
```
