/** 开放接口的 OpenAPI 3 描述（GET /open/v1/openapi.json，可导入 Apifox / Postman）。 */
export function openApiSpec(): Record<string, unknown> {
  const mention = {
    type: "object",
    properties: {
      id: { type: "integer" },
      projectId: { type: "integer" },
      projectName: { type: "string" },
      title: { type: "string" },
      url: { type: "string", description: "原文链接" },
      summary: { type: "string" },
      content: { type: "string", description: "正文（仅详情接口返回）" },
      platform: { type: "string", enum: ["news", "weibo", "wechat", "douyin", "xhs", "video", "review", "complaint", "web", "forum", "other"] },
      platformName: { type: "string" },
      source: { type: "string", description: "采集来源（信息源名称）" },
      siteName: { type: "string", nullable: true, description: "媒体或站点名" },
      author: { type: "string", nullable: true },
      publishedAt: { type: "string", format: "date-time", nullable: true },
      collectedAt: { type: "string", format: "date-time" },
      updatedAt: { type: "string", format: "date-time", description: "AI 研判或人工校正后更新，用于增量同步" },
      relevant: { type: "boolean", nullable: true, description: "是否与项目相关（null = 尚未研判）" },
      score: { type: "integer", nullable: true, minimum: 1, maximum: 5, description: "情感分（人工校正优先）" },
      sentiment: { type: "string", nullable: true, enum: ["positive", "neutral", "negative"] },
      sentimentText: { type: "string", nullable: true, enum: ["好评", "中评", "差评"] },
      category: { type: "string", nullable: true },
      risk: { type: "string", nullable: true, enum: ["none", "low", "medium", "high"] },
      publisher: { type: "string", nullable: true, enum: ["official", "media", "self_media", "user", "marketing", "unknown"] },
      aiSummary: { type: "string", nullable: true },
      aiReason: { type: "string", nullable: true },
      aiStatus: { type: "string", enum: ["pending", "done", "failed", "skipped"] },
      manualScore: { type: "integer", nullable: true },
      terms: { type: "array", items: { type: "string" } },
      metrics: {
        type: "object",
        properties: {
          likes: { type: "integer" },
          comments: { type: "integer" },
          shares: { type: "integer" },
          views: { type: "integer" },
          collects: { type: "integer" },
          rating: { type: "number", minimum: 1, maximum: 5, description: "点评的游客打分（携程等，满分 5 分）" },
        },
      },
      spread: {
        type: "object",
        description: "统一口径的传播数据，平台没有的为 0",
        properties: {
          reads: { type: "integer", description: "阅读 / 曝光 / 播放量" },
          likes: { type: "integer" },
          comments: { type: "integer" },
          shares: { type: "integer" },
          collects: { type: "integer" },
          interactions: { type: "integer", description: "互动量：转发 + 评论 + 收藏（默认含点赞）" },
          reprints: { type: "integer", description: "全网同标题转载数" },
        },
      },
      region: { type: "string", nullable: true, enum: ["拉萨", "日喀则", "昌都", "林芝", "山南", "那曲", "阿里", "全域"], description: "主要归属地市" },
      regions: { type: "array", items: { type: "string" }, description: "提到的全部地市" },
      media: { type: "string", nullable: true, description: "发布媒体（官方媒体库里的名称）" },
      mediaLevel: { type: "string", nullable: true, enum: ["central", "regional", "gov", "other"] },
      genre: { type: "string", nullable: true, description: "体裁：消息、通讯、评论、访谈、图片、图文、短视频、直播、专题" },
      section: { type: "string", nullable: true, description: "版面（数字报）" },
      riskTags: { type: "array", items: { type: "string" }, description: "命中的风险子类" },
      heavy: { type: "boolean", description: "是否重磅稿件" },
      level: { type: "string", nullable: true, enum: ["l1", "l2", "l3", "l4", "positive"], description: "舆情等级：Ⅰ–Ⅳ 级、正面典型" },
      dupCount: { type: "integer", description: "同项目内同标题转载数" },
      deleted: { type: "boolean", description: "已在后台删除（只会出现在 updated_since 增量同步结果里，调用方应删除本地记录）" },
    },
  };
  const listParams = [
    { name: "days", in: "query", schema: { type: "integer" }, description: "最近 N 天（按发布时间）" },
    { name: "since", in: "query", schema: { type: "string", format: "date-time" } },
    { name: "until", in: "query", schema: { type: "string", format: "date-time" } },
    { name: "sentiment", in: "query", schema: { type: "string", enum: ["positive", "neutral", "negative", "pending"] } },
    { name: "platform", in: "query", schema: { type: "string" } },
    { name: "risk", in: "query", schema: { type: "string", enum: ["none", "low", "medium", "high"] } },
    { name: "relevance", in: "query", schema: { type: "string", enum: ["relevant", "irrelevant", "all"], default: "relevant" } },
    { name: "q", in: "query", schema: { type: "string" }, description: "标题、摘要、来源模糊搜索" },
    { name: "region", in: "query", schema: { type: "string" }, description: "地市（拉萨、日喀则、昌都、林芝、山南、那曲、阿里）或「全域」" },
    { name: "media", in: "query", schema: { type: "string" }, description: "发布媒体名称；* = 任一官方媒体" },
    { name: "level", in: "query", schema: { type: "string", enum: ["l1", "l2", "l3", "l4", "positive"] } },
    { name: "heavy", in: "query", schema: { type: "string", enum: ["1"] }, description: "只看重磅稿件" },
    { name: "updated_since", in: "query", schema: { type: "string", format: "date-time" }, description: "增量同步：返回 updatedAt 晚于此时间的记录（含不相关、已删除的，用 relevant / deleted 判断），按 updatedAt 升序" },
    { name: "page", in: "query", schema: { type: "integer", default: 1 } },
    { name: "page_size", in: "query", schema: { type: "integer", default: 50, maximum: 200 } },
  ];
  const counts = {
    type: "object",
    description: "声量与情感统计（相关舆情，不含不相关与已删除）",
    properties: {
      total: { type: "integer", description: "声量" },
      positive: { type: "integer" },
      neutral: { type: "integer" },
      negative: { type: "integer" },
      pending: { type: "integer", description: "等待 AI 研判" },
      highRisk: { type: "integer" },
      mediumRisk: { type: "integer" },
      avgScore: { type: "number", nullable: true },
    },
  };
  const ref = {
    type: "object",
    properties: {
      mentionId: { type: "integer" },
      projectId: { type: "integer" },
      projectName: { type: "string" },
      title: { type: "string" },
      url: { type: "string", description: "原文链接" },
      source: { type: "string" },
      platform: { type: "string" },
      publishedAt: { type: "string", format: "date-time" },
    },
  };
  const briefSummary = {
    type: "object",
    properties: {
      id: { type: "integer" },
      scope: { type: "string", enum: ["all", "project"], description: "all = 全部项目汇总；project = 单个项目" },
      projectId: { type: "integer", nullable: true },
      projectName: { type: "string", nullable: true },
      period: { type: "string", enum: ["daily", "weekly"] },
      periodText: { type: "string", enum: ["日报", "周报"] },
      title: { type: "string" },
      status: { type: "string", enum: ["generating", "ready", "failed"] },
      trigger: { type: "string", enum: ["manual", "schedule", "api"] },
      endDay: { type: "string", description: "统计的最后一天（北京时间 YYYY-MM-DD）" },
      windowStart: { type: "string", format: "date-time" },
      windowEnd: { type: "string", format: "date-time" },
      partial: { type: "boolean", description: "统计区间还没结束（例如今天截至现在）" },
      createdAt: { type: "string", format: "date-time" },
      finishedAt: { type: "string", format: "date-time", nullable: true },
      error: { type: "string", nullable: true },
      headline: { type: "string", nullable: true, description: "一句话总体态势" },
      current: counts,
      previous: { ...counts, description: "上一期（前一日 / 前一周的同样时段）" },
      url: { type: "string", nullable: true, description: "后台查看地址（设置了系统访问地址时才有）" },
    },
  };
  const brief = {
    type: "object",
    properties: {
      ...briefSummary.properties,
      overview: { type: "string", nullable: true },
      compareText: { type: "string", nullable: true, description: "「前一日」「前一周」「前一日同时段」" },
      projects: {
        type: "array",
        description: "各景区声量变化（汇总简报）",
        items: { type: "object", properties: { projectId: { type: "integer" }, name: { type: "string" }, current: counts, previous: counts } },
      },
      events: {
        type: "array",
        description: "核心负面事件（最多 3 个）",
        items: {
          type: "object",
          properties: {
            title: { type: "string" },
            projectName: { type: "string", nullable: true },
            summary: { type: "string" },
            level: { type: "string", enum: ["high", "medium", "low"] },
            suggestion: { type: "string" },
            count: { type: "integer", description: "涉及的负面内容条数（含转载）" },
            refs: { type: "array", items: ref },
          },
        },
      },
      complaints: {
        type: "array",
        description: "高频槽点：差评按类别归类",
        items: {
          type: "object",
          properties: {
            category: { type: "string" },
            count: { type: "integer" },
            previous: { type: "integer" },
            share: { type: "number", description: "占本期差评的比例 0–1" },
            points: { type: "string" },
            refs: { type: "array", items: ref },
          },
        },
      },
      suggestions: { type: "array", items: { type: "string" }, description: "应对建议" },
      platforms: { type: "array", items: { type: "object", properties: { platform: { type: "string" }, count: { type: "integer" }, negative: { type: "integer" } } } },
      daily: { type: "array", description: "周报的每日分布", items: { type: "object" } },
      writer: { type: "string", nullable: true, enum: ["ai", "rule"], description: "ai = 大模型撰写；rule = 没配 AI 或调用失败时按规则生成" },
      aiModel: { type: "string", nullable: true },
      aiNote: { type: "string", nullable: true },
      markdown: { type: "string", description: "Markdown 全文" },
      text: { type: "string", description: "纯文本版（适合粘贴到微信）" },
    },
  };
  const briefFilters = [
    { name: "project_id", in: "query", schema: { type: "integer" }, description: "只看某个项目的简报" },
    { name: "scope", in: "query", schema: { type: "string", enum: ["all", "project"] }, description: "all = 汇总简报；project = 项目简报" },
    { name: "period", in: "query", schema: { type: "string", enum: ["daily", "weekly"] } },
  ];
  const format = { name: "format", in: "query", schema: { type: "string", enum: ["json", "markdown", "text"], default: "json" }, description: "markdown / text 时直接返回文本" };
  const paged = (item: unknown) => ({
    type: "object",
    properties: { data: { type: "array", items: item }, total: { type: "integer" }, page: { type: "integer" }, pageSize: { type: "integer" } },
  });
  const ok = (schema: unknown) => ({ "200": { description: "成功", content: { "application/json": { schema } } } });
  return {
    openapi: "3.0.3",
    info: { title: "舆情监测开放接口", version: "1.0.0", description: "Authorization: Bearer <API Key>。密钥在后台「开放接口」页创建。每个密钥每分钟最多 120 次请求。" },
    servers: [{ url: "/open/v1" }],
    components: { securitySchemes: { bearer: { type: "http", scheme: "bearer" } }, schemas: { Mention: mention, Brief: brief, BriefSummary: briefSummary } },
    security: [{ bearer: [] }],
    paths: {
      "/projects": { get: { summary: "项目列表", responses: ok({ type: "object" }) } },
      "/projects/{id}": { get: { summary: "项目详情", parameters: [{ name: "id", in: "path", required: true, schema: { type: "integer" } }], responses: ok({ type: "object" }) } },
      "/mentions": {
        get: {
          summary: "舆情列表（可跨项目；适合增量同步）",
          parameters: [{ name: "project_id", in: "query", schema: { type: "integer" } }, ...listParams],
          responses: ok(paged({ $ref: "#/components/schemas/Mention" })),
        },
      },
      "/projects/{id}/mentions": {
        get: {
          summary: "某个项目的舆情列表",
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "integer" } }, ...listParams],
          responses: ok(paged({ $ref: "#/components/schemas/Mention" })),
        },
      },
      "/mentions/{id}": { get: { summary: "舆情详情（含正文）", parameters: [{ name: "id", in: "path", required: true, schema: { type: "integer" } }], responses: ok({ type: "object", properties: { data: { $ref: "#/components/schemas/Mention" } } }) } },
      "/projects/{id}/stats": {
        get: {
          summary: "项目统计（情感分布、趋势、平台、类别）",
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "integer" } }, { name: "days", in: "query", schema: { type: "integer", default: 30 } }],
          responses: ok({ type: "object" }),
        },
      },
      "/briefs": {
        get: {
          summary: "舆情简报列表（新的在前）",
          parameters: [...briefFilters, { name: "page", in: "query", schema: { type: "integer", default: 1 } }, { name: "page_size", in: "query", schema: { type: "integer", default: 20, maximum: 100 } }],
          responses: ok(paged({ $ref: "#/components/schemas/BriefSummary" })),
        },
        post: {
          summary: "按需生成简报（要调大模型，每个密钥每分钟最多 10 次）",
          description: "默认立即返回 202（status = generating），之后用 GET /briefs/{id} 取结果；wait = true 时等生成完（最多约 2 分钟）再返回。限定了项目的密钥只能生成这些项目的简报。",
          requestBody: {
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    period: { type: "string", enum: ["daily", "weekly"], default: "daily" },
                    projectId: { type: "integer", description: "不传 = 全部项目的汇总简报" },
                    endDay: { type: "string", description: "统计的最后一天（YYYY-MM-DD，北京时间），默认今天；日报统计这一天，周报统计截至这一天的 7 天" },
                    wait: { type: "boolean", default: false },
                    push: { type: "boolean", default: false, description: "生成后按推送渠道的规则推送" },
                  },
                },
              },
            },
          },
          responses: { ...ok({ type: "object", properties: { data: { $ref: "#/components/schemas/Brief" } } }), "202": { description: "已开始生成" } },
        },
      },
      "/briefs/latest": {
        get: {
          summary: "最新一份已生成的简报（按统计日期）",
          parameters: [...briefFilters, format],
          responses: ok({ type: "object", properties: { data: { $ref: "#/components/schemas/Brief" } } }),
        },
      },
      "/briefs/{id}": {
        get: {
          summary: "简报全文：声量变化、核心负面事件、高频槽点、应对建议",
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "integer" } }, format],
          responses: ok({ type: "object", properties: { data: { $ref: "#/components/schemas/Brief" } } }),
        },
      },
      "/ingest": {
        post: {
          summary: "推送内容（需要 ingest 权限）：采购的数据服务、本机采集器用",
          requestBody: {
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["items"],
                  properties: {
                    source: { type: "string", description: "信息源 id：douyin / xhs / heimao / ctrip / push（默认）或自定义源 id" },
                    projectId: { type: "integer", description: "指定项目时按信任模式收录（标题里没出现关键词也收）；source 为 ctrip 时内容来自这个项目的景点页，直接收进这个项目" },
                    query: { type: "string" },
                    items: {
                      type: "array",
                      maxItems: 200,
                      items: {
                        type: "object",
                        required: ["url", "title"],
                        properties: {
                          url: { type: "string" },
                          title: { type: "string" },
                          summary: { type: "string" },
                          content: { type: "string" },
                          author: { type: "string" },
                          siteName: { type: "string" },
                          publishedAt: { type: "string", description: "ISO 时间或 Unix 时间戳" },
                          platform: { type: "string" },
                          imageUrl: { type: "string" },
                          metrics: { type: "object" },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
          responses: ok({ type: "object" }),
        },
      },
      "/collector/hello": {
        get: {
          summary: "本机采集器测试连接（需要 ingest 权限）：返回系统版本、密钥名称、各平台要采的搜索词 / 景点页个数，并登记这台采集器",
          parameters: [
            { name: "collector", in: "query", schema: { type: "string" }, description: "本机编号（采集器第一次运行时生成）" },
            { name: "name", in: "query", schema: { type: "string" }, description: "电脑名称" },
            { name: "sites", in: "query", schema: { type: "string" }, description: "这台负责的平台，逗号分隔：douyin,xhs,heimao,ctrip" },
          ],
          responses: ok({ type: "object" }),
        },
      },
      "/collector/tasks": {
        get: {
          summary: "本机采集器的任务清单（需要 ingest 权限）：抖音、小红书、黑猫投诉按 queries 搜索；携程点评打开 pages 里的景点页",
          parameters: [
            { name: "collector", in: "query", schema: { type: "string" }, description: "本机编号" },
            { name: "name", in: "query", schema: { type: "string" }, description: "电脑名称" },
            { name: "sites", in: "query", schema: { type: "string" }, description: "只要这几个平台的任务（几台电脑分工时用），逗号分隔；不带返回全部" },
          ],
          responses: ok({ type: "object" }),
        },
      },
      "/collector/heartbeat": {
        post: {
          summary: "本机采集器心跳（需要 ingest 权限）：报告在线和各平台登录状态，离线或登录失效时触发实时预警",
          requestBody: {
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    collectorId: { type: "string", description: "本机编号；也可以放在 X-Collector-Id 请求头里。不带的记在「旧版采集器」上" },
                    name: { type: "string", description: "电脑名称" },
                    version: { type: "string" },
                    os: { type: "string", enum: ["windows", "mac", "linux"] },
                    kind: { type: "string", enum: ["app", "cli"], description: "app 桌面版 / cli 命令行" },
                    enabledSites: { type: "array", items: { type: "string" }, description: "这台负责的平台" },
                    running: { type: "boolean" },
                    paused: { type: "boolean" },
                    nextRunAt: { type: "string", format: "date-time" },
                    intervalMinutes: { type: "integer", description: "心跳间隔（分钟），超过 3 个间隔没收到心跳判为离线" },
                    sites: {
                      type: "object",
                      description: "各平台最近一次采集的状态，例如 { douyin: { ok: false, error: '登录已失效' } }",
                      additionalProperties: { type: "object", properties: { ok: { type: "boolean" }, error: { type: "string" }, at: { type: "string", format: "date-time" } } },
                    },
                  },
                },
              },
            },
          },
          responses: ok({ type: "object" }),
        },
      },
    },
  };
}
