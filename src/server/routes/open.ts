/**
 * 开放接口（/open/v1/*），给自家平台调用。
 *
 * 鉴权：Authorization: Bearer <API Key>（也可用 X-API-Key 头）。密钥在后台「开放接口」页创建，
 * 可限定权限（read 读数据 / ingest 推送数据）和可见项目。每个密钥每分钟最多 120 次请求。
 *
 * 增量同步：GET /open/v1/mentions?updated_since=<上次拿到的最大 updatedAt>
 * 按 updatedAt 升序返回；AI 研判完成或人工校正后 updatedAt 会更新，所以情感结论变化也能同步到。
 *
 * 舆情简报：GET /open/v1/briefs（列表）、/briefs/latest（最新一份）、/briefs/{id}（全文，format=markdown 返回 Markdown），
 * POST /open/v1/briefs 按需生成（wait=true 时等生成完再返回）。限定了项目的密钥只能看到、生成这些项目的简报。
 */
import type { Context, Hono } from "hono";
import { apiLimiter, authenticateApiKey, clientIp, principalCanSee, type ApiPrincipal, type ApiScope } from "../auth.ts";
import { getProject, listProjects, toProjectViews } from "../collect/projects.ts";
import { collectorTasks, ingestItems } from "../collect/runner.ts";
import { cleanComments, unseenUrls } from "../collect/store.ts";
import { listCollectorBackfills, reportCollectorBackfill } from "../collect/official.ts";
import { getSource, isCollectorSource } from "../collect/sources.ts";
import { cleanCollectorSites, recordCollectorHeartbeat, touchCollector, type CollectorContact } from "../collect/collectors.ts";
import { VERSION } from "../version.ts";
import { getMentionDetail, listMentions, projectStats } from "../queries.ts";
import { parseFilter } from "./admin.ts";
import { openApiSpec } from "./openapi.ts";
import { parseDate } from "../lib/normalize.ts";
import { createBrief, parseBriefRequest, waitForBrief } from "../brief/service.ts";
import { getBrief, latestBrief, listBriefs, toOpenBrief, toOpenBriefSummary, type BriefFilter } from "../brief/store.ts";
import { PLATFORM_LABEL, SENTIMENT_TEXT, isPlatform, type BriefView, type MentionView, type ProjectView } from "../../shared/types.ts";
import type { RawItem } from "../collect/types.ts";

function err(c: Context, status: 400 | 401 | 403 | 404 | 409 | 429, code: string, message: string): Response {
  return c.json({ error: { code, message } }, status);
}

function principal(c: Context): ApiPrincipal {
  return c.get("principal" as never) as ApiPrincipal;
}

function requireScope(c: Context, scope: ApiScope): Response | null {
  return principal(c).scopes.includes(scope) ? null : err(c, 403, "forbidden", `该密钥没有 ${scope} 权限`);
}

function toOpenProject(p: ProjectView) {
  return {
    id: p.id,
    name: p.name,
    description: p.description,
    keywords: p.keywords,
    enabled: p.enabled,
    intervalHours: p.intervalHours,
    lastRunAt: p.lastRunAt,
    nextRunAt: p.nextRunAt,
    stats: { total: p.stats.total, last24h: p.stats.last24h, week: p.stats.week },
  };
}

export function toOpenMention(m: MentionView, content?: string) {
  return {
    id: m.id,
    projectId: m.projectId,
    projectName: m.projectName,
    title: m.item.title,
    url: m.item.url,
    summary: m.item.summary,
    ...(content !== undefined ? { content } : {}),
    platform: m.item.platform,
    platformName: PLATFORM_LABEL[m.item.platform],
    source: m.item.sourceName,
    siteName: m.item.siteName,
    author: m.item.author,
    publishedAt: m.item.publishedAt,
    collectedAt: m.matchedAt,
    updatedAt: m.updatedAt,
    relevant: m.effective.relevant,
    score: m.effective.score,
    sentiment: m.effective.label,
    sentimentText: m.effective.label ? SENTIMENT_TEXT[m.effective.label] : null,
    category: m.ai.category,
    risk: m.ai.risk,
    publisher: m.ai.publisher,
    aiSummary: m.ai.summary,
    aiReason: m.ai.reason,
    aiStatus: m.ai.status,
    manualScore: m.manual.score,
    terms: m.terms,
    metrics: m.item.metrics,
    /** 统一口径的传播数据：阅读量、点赞、评论、转发、收藏、互动量、转载量（平台没有的为 0） */
    spread: m.item.spread,
    region: m.item.tags.region,
    regions: m.item.tags.regions,
    media: m.item.tags.media,
    mediaLevel: m.item.tags.mediaLevel,
    genre: m.item.tags.genre,
    section: m.item.tags.section,
    riskTags: m.item.tags.riskTags,
    heavy: m.item.tags.heavy,
    level: m.level,
    dupCount: m.dupCount,
    deleted: Boolean(m.deletedAt),
  };
}

function allowedProjectIds(p: ApiPrincipal): number[] | null {
  return p.projectIds;
}

function num(v: string | undefined, fallback: number): number {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function toRawItem(v: unknown): RawItem | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  const url = typeof o.url === "string" ? o.url.trim() : "";
  const title = typeof o.title === "string" ? o.title.trim() : "";
  if (!/^https?:\/\//i.test(url) || !title) return null;
  const s = (k: string, max: number) => (typeof o[k] === "string" ? (o[k] as string).slice(0, max) : null);
  const published = typeof o.publishedAt === "number" || typeof o.publishedAt === "string" ? parseDate(o.publishedAt as string | number) : null;
  const metrics = o.metrics && typeof o.metrics === "object" ? (o.metrics as Record<string, number>) : undefined;
  return {
    url,
    title: title.slice(0, 300),
    summary: s("summary", 2000),
    content: s("content", 20_000),
    author: s("author", 80),
    siteName: s("siteName", 60),
    publishedAt: published,
    imageUrl: s("imageUrl", 600),
    platform: isPlatform(o.platform) ? o.platform : undefined,
    metrics,
    comments: cleanComments(o.comments),
    raw: o.raw && typeof o.raw === "object" ? o.raw : undefined,
  };
}

export function registerOpenRoutes(app: Hono): void {
  app.get("/open/v1/openapi.json", (c) => c.json(openApiSpec()));

  app.use("/open/v1/*", async (c, next) => {
    if (c.req.path === "/open/v1/openapi.json") return next();
    const p = authenticateApiKey(c);
    if (!p) return err(c, 401, "unauthorized", "缺少或无效的 API Key（Authorization: Bearer yq_...）");
    const wait = apiLimiter.take(`key:${p.id}`, 120, 60_000);
    if (wait) {
      c.header("Retry-After", String(wait));
      return err(c, 429, "rate_limited", `请求过于频繁，请 ${wait} 秒后重试`);
    }
    c.set("principal" as never, p as never);
    return next();
  });

  app.get("/open/v1/projects", (c) => {
    const denied = requireScope(c, "read");
    if (denied) return denied;
    const p = principal(c);
    const rows = listProjects().filter((r) => principalCanSee(p, r.id));
    return c.json({ data: toProjectViews(rows).map(toOpenProject) });
  });

  app.get("/open/v1/projects/:id", (c) => {
    const denied = requireScope(c, "read");
    if (denied) return denied;
    const id = Number(c.req.param("id"));
    const row = getProject(id);
    if (!row || !principalCanSee(principal(c), id)) return err(c, 404, "not_found", "项目不存在");
    return c.json({ data: toOpenProject(toProjectViews([row])[0]!) });
  });

  const listHandler = (projectId: number | null) => (c: Context) => {
    const p = principal(c);
    const filter = parseFilter((k) => c.req.query(k));
    const updatedSince = c.req.query("updated_since") ?? c.req.query("updatedSince");
    // 增量同步要拿到所有变化（包括被判为不相关、被删除的），调用方按 relevant / deleted 字段决定保留与否
    if (filter.relevance === undefined) filter.relevance = updatedSince ? "all" : "relevant";
    const since = updatedSince && !Number.isNaN(Date.parse(updatedSince)) ? new Date(updatedSince).toISOString() : updatedSince ? "invalid" : null;
    if (since === "invalid") return err(c, 400, "bad_request", "updated_since 不是有效时间");
    const page = num(c.req.query("page"), 1);
    const pageSize = Math.min(num(c.req.query("page_size") ?? c.req.query("pageSize"), 50), 200);
    const r = listMentions(filter, { projectId, projectIds: allowedProjectIds(p), updatedSince: since, fold: c.req.query("fold") === "1" }, page, pageSize);
    return c.json({ data: r.items.map((m) => toOpenMention(m)), total: r.total, page: r.page, pageSize: r.pageSize });
  };

  app.get("/open/v1/mentions", (c) => {
    const denied = requireScope(c, "read");
    if (denied) return denied;
    const projectId = Number(c.req.query("project_id") ?? c.req.query("projectId") ?? 0) || null;
    if (projectId && !principalCanSee(principal(c), projectId)) return err(c, 404, "not_found", "项目不存在");
    return listHandler(projectId)(c);
  });

  app.get("/open/v1/projects/:id/mentions", (c) => {
    const denied = requireScope(c, "read");
    if (denied) return denied;
    const id = Number(c.req.param("id"));
    if (!getProject(id) || !principalCanSee(principal(c), id)) return err(c, 404, "not_found", "项目不存在");
    return listHandler(id)(c);
  });

  app.get("/open/v1/mentions/:id", (c) => {
    const denied = requireScope(c, "read");
    if (denied) return denied;
    const m = getMentionDetail(Number(c.req.param("id")));
    if (!m || !principalCanSee(principal(c), m.projectId)) return err(c, 404, "not_found", "条目不存在");
    return c.json({ data: toOpenMention(m, m.content) });
  });

  app.get("/open/v1/projects/:id/stats", (c) => {
    const denied = requireScope(c, "read");
    if (denied) return denied;
    const id = Number(c.req.param("id"));
    if (!getProject(id) || !principalCanSee(principal(c), id)) return err(c, 404, "not_found", "项目不存在");
    return c.json({ data: projectStats(id, num(c.req.query("days"), 30)) });
  });

  /* ---------- 舆情简报 ---------- */
  const canSeeBrief = (p: ApiPrincipal, v: BriefView) => !p.projectIds || (v.scope === "project" && v.projectId !== null && p.projectIds.includes(v.projectId));

  /** 列表与「最新一份」共用的筛选：project_id、scope（all 汇总 / project 项目）、period（daily / weekly） */
  const briefFilter = (c: Context): BriefFilter | Response => {
    const p = principal(c);
    const projectId = Number(c.req.query("project_id") ?? c.req.query("projectId") ?? 0) || null;
    if (projectId && !principalCanSee(p, projectId)) return err(c, 404, "not_found", "项目不存在");
    const scope = c.req.query("scope");
    const period = c.req.query("period");
    return {
      projectId,
      projectIds: p.projectIds,
      scope: scope === "all" || scope === "project" ? scope : undefined,
      period: period === "daily" || period === "weekly" ? period : undefined,
    };
  };

  const briefBody = (c: Context, v: BriefView) => {
    const format = c.req.query("format");
    if (format === "markdown" || format === "md") return c.body(v.markdown, 200, { "content-type": "text/markdown; charset=utf-8" });
    if (format === "text") return c.body(v.text, 200, { "content-type": "text/plain; charset=utf-8" });
    return c.json({ data: toOpenBrief(v) });
  };

  app.get("/open/v1/briefs", (c) => {
    const denied = requireScope(c, "read");
    if (denied) return denied;
    const f = briefFilter(c);
    if (f instanceof Response) return f;
    const r = listBriefs(f, num(c.req.query("page"), 1), Math.min(num(c.req.query("page_size") ?? c.req.query("pageSize"), 20), 100));
    return c.json({ data: r.items.map(toOpenBriefSummary), total: r.total, page: r.page, pageSize: r.pageSize });
  });

  // 固定路径要在 /open/v1/briefs/:id 之前注册
  app.get("/open/v1/briefs/latest", (c) => {
    const denied = requireScope(c, "read");
    if (denied) return denied;
    const f = briefFilter(c);
    if (f instanceof Response) return f;
    const v = latestBrief(f);
    return v ? briefBody(c, v) : err(c, 404, "not_found", "还没有符合条件的简报");
  });

  app.get("/open/v1/briefs/:id", (c) => {
    const denied = requireScope(c, "read");
    if (denied) return denied;
    const v = getBrief(Number(c.req.param("id")));
    if (!v || !canSeeBrief(principal(c), v)) return err(c, 404, "not_found", "简报不存在");
    return briefBody(c, v);
  });

  app.post("/open/v1/briefs", async (c) => {
    const denied = requireScope(c, "read");
    if (denied) return denied;
    const p = principal(c);
    // 生成要调大模型，单独限流
    const wait = apiLimiter.take(`brief:${p.id}`, 10, 60_000);
    if (wait) {
      c.header("Retry-After", String(wait));
      return err(c, 429, "rate_limited", `生成过于频繁，请 ${wait} 秒后重试`);
    }
    const b = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    try {
      const req = parseBriefRequest(b ?? {}, "api");
      if (req.projectId && !principalCanSee(p, req.projectId)) return err(c, 404, "not_found", "项目不存在");
      if (req.scope === "all" && p.projectIds) return err(c, 403, "forbidden", "该密钥限定了项目，不能生成全部项目的汇总简报，请传 projectId");
      const created = createBrief(req);
      const shouldWait = b?.wait === true || c.req.query("wait") === "1" || c.req.query("wait") === "true";
      const v = (shouldWait ? await waitForBrief(created.id, 120_000) : null) ?? created;
      return c.json({ data: toOpenBrief(v) }, v.status === "generating" ? 202 : 200);
    } catch (e) {
      return err(c, 400, "bad_request", e instanceof Error ? e.message : String(e));
    }
  });

  app.post("/open/v1/ingest", async (c) => {
    const denied = requireScope(c, "ingest");
    if (denied) return denied;
    const b = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!b || !Array.isArray(b.items)) return err(c, 400, "bad_request", "请求体需要 items 数组");
    if (b.items.length > 200) return err(c, 400, "bad_request", "单次最多推送 200 条");
    const projectId = Number(b.projectId ?? b.project_id ?? 0) || null;
    if (projectId && !principalCanSee(principal(c), projectId)) return err(c, 403, "forbidden", "该密钥不能写入这个项目");
    const items = b.items.map(toRawItem).filter((x): x is RawItem => Boolean(x));
    try {
      const r = ingestItems({
        sourceId: typeof b.source === "string" && b.source ? b.source : "push",
        projectId,
        query: typeof b.query === "string" ? b.query.slice(0, 60) : null,
        items,
      });
      // 本机采集器推送的：记一次「来过」（旧版脚本没有本机编号，记在旧版那条上）
      const src = getSource(typeof b.source === "string" ? b.source : "");
      if (src && isCollectorSource(src)) touchCollector(collectorContact(c));
      return c.json({ data: { accepted: items.length, rejected: b.items.length - items.length, inserted: r.inserted, matched: r.matched, blocked: r.blocked } });
    } catch (e) {
      return err(c, 400, "bad_request", e instanceof Error ? e.message : String(e));
    }
  });

  // 本机采集器心跳：新版采集器每 10 分钟一次（采集中也发），带上本机编号、负责的平台、各平台的登录状态，离线能在半小时内发现
  app.post("/open/v1/collector/heartbeat", async (c) => {
    const denied = requireScope(c, "ingest");
    if (denied) return denied;
    const b = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    const v = recordCollectorHeartbeat(b && typeof b === "object" ? b : {}, { ip: clientIp(c), keyId: principal(c).id, headerId: c.req.header("x-collector-id") });
    return c.json({ data: { ok: true, serverTime: new Date().toISOString(), heartbeatAt: v.heartbeatAt, collectorId: v.id } });
  });

  /** 本机采集器：这些链接里哪些还没入库（只给新内容打开详情页抓评论，省时间也少触发验证） */
  app.post("/open/v1/collector/unseen", async (c) => {
    const denied = requireScope(c, "ingest");
    if (denied) return denied;
    const b = (await c.req.json().catch(() => null)) as { urls?: unknown } | null;
    const urls = Array.isArray(b?.urls) ? b.urls.filter((u): u is string => typeof u === "string" && /^https?:\/\//i.test(u)).slice(0, 200) : [];
    return c.json({ data: { unseen: unseenUrls(urls) } });
  });

  /** 采集任务。?sites=douyin,xhs 只要这几个平台的（几台电脑分工时，每台只取自己负责的）；旧版脚本不带参数，返回全部 */
  app.get("/open/v1/collector/tasks", (c) => {
    const denied = requireScope(c, "ingest");
    if (denied) return denied;
    const p = principal(c);
    touchCollector(collectorContact(c));
    const sites = cleanCollectorSites(c.req.query("sites"));
    return c.json({ data: collectorTasks().filter((t) => principalCanSee(p, t.projectId) && (!sites || (sites as string[]).includes(t.site))) });
  });

  /**
   * 采集器「测试连接」：地址对不对、密钥能不能用（要「推送」权限），顺便登记这台采集器。
   * sites：各平台要采的搜索词 / 景点页个数（这个密钥能看到的项目）。
   */
  app.get("/open/v1/collector/hello", (c) => {
    const denied = requireScope(c, "ingest");
    if (denied) return denied;
    const p = principal(c);
    touchCollector(collectorContact(c));
    const tasks = collectorTasks().filter((t) => principalCanSee(p, t.projectId));
    const sites: Record<string, number> = {};
    for (const t of tasks) sites[t.site] = (sites[t.site] ?? 0) + (t.pages?.length ? t.pages.length : t.queries.length);
    return c.json({
      data: {
        ok: true,
        name: "舆情系统",
        version: VERSION,
        keyName: p.name,
        projects: new Set(tasks.map((t) => t.projectId)).size,
        tasks: tasks.length,
        sites,
        serverTime: new Date().toISOString(),
      },
    });
  });

  app.get("/open/v1/collector/backfills", (c) => {
    const denied = requireScope(c, "ingest");
    if (denied) return denied;
    touchCollector(collectorContact(c));
    return c.json({ data: listCollectorBackfills() });
  });

  app.post("/open/v1/collector/backfills/:id/progress", async (c) => {
    const denied = requireScope(c, "ingest");
    if (denied) return denied;
    touchCollector(collectorContact(c));
    const id = Number(c.req.param("id"));
    if (!Number.isInteger(id) || id <= 0) return err(c, 400, "bad_request", "无效的补采任务编号");
    const b = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!b) return err(c, 400, "bad_request", "请求体格式不对");
    const rawItems = Array.isArray(b.items) ? b.items : [];
    if (rawItems.length > 500) return err(c, 400, "bad_request", "单次最多提交 500 条");
    const items = rawItems.map(toRawItem).filter((x): x is RawItem => Boolean(x));
    try {
      const r = reportCollectorBackfill(id, {
        items,
        cursor: typeof b.cursor === "string" ? b.cursor.slice(0, 80) : null,
        accountName: typeof b.accountName === "string" ? b.accountName.slice(0, 60) : null,
        advance: b.advance !== false,
        finished: b.finished === true,
        failed: b.failed === true,
        error: typeof b.error === "string" ? b.error.slice(0, 300) : null,
      });
      return c.json({ data: r });
    } catch (e) {
      return err(c, 400, "bad_request", e instanceof Error ? e.message : String(e));
    }
  });
}

/** 采集器随请求带的本机信息：?collector=&name=&sites=（取任务、测试连接），X-Collector-Id 请求头（所有请求） */
function collectorContact(c: Context): CollectorContact {
  return {
    id: c.req.query("collector") ?? c.req.header("x-collector-id"),
    name: c.req.query("name"),
    sites: c.req.query("sites"),
    ip: clientIp(c),
    keyId: principal(c).id,
  };
}
