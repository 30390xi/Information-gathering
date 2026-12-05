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
      platform: { type: "string", enum: ["news", "weibo", "douyin", "xhs", "video", "web", "forum", "other"] },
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
      metrics: { type: "object", properties: { likes: { type: "integer" }, comments: { type: "integer" }, shares: { type: "integer" }, views: { type: "integer" } } },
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
    { name: "updated_since", in: "query", schema: { type: "string", format: "date-time" }, description: "增量同步：返回 updatedAt 晚于此时间的记录（含不相关、已删除的，用 relevant / deleted 判断），按 updatedAt 升序" },
    { name: "page", in: "query", schema: { type: "integer", default: 1 } },
    { name: "page_size", in: "query", schema: { type: "integer", default: 50, maximum: 200 } },
  ];
  const paged = (item: unknown) => ({
    type: "object",
    properties: { data: { type: "array", items: item }, total: { type: "integer" }, page: { type: "integer" }, pageSize: { type: "integer" } },
  });
  const ok = (schema: unknown) => ({ "200": { description: "成功", content: { "application/json": { schema } } } });
  return {
    openapi: "3.0.3",
    info: { title: "舆情监测开放接口", version: "1.0.0", description: "Authorization: Bearer <API Key>。密钥在后台「开放接口」页创建。每个密钥每分钟最多 120 次请求。" },
    servers: [{ url: "/open/v1" }],
    components: { securitySchemes: { bearer: { type: "http", scheme: "bearer" } }, schemas: { Mention: mention } },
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
                    source: { type: "string", description: "信息源 id：douyin / xhs / push（默认）或自定义源 id" },
                    projectId: { type: "integer", description: "指定项目时按信任模式收录（标题里没出现关键词也收）" },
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
      "/collector/tasks": { get: { summary: "本机采集器的任务清单（需要 ingest 权限）", responses: ok({ type: "object" }) } },
    },
  };
}
