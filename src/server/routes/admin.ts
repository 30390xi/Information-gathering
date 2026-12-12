/**
 * 管理后台接口（/api/*）。除登录相关接口外都要求已登录（设置了 ADMIN_PASSWORD 时）。
 */
import type { Context, Hono } from "hono";
import { authRequired, checkPassword, clientIp, createApiKey, deleteApiKey, endSession, isLoggedIn, listApiKeys, loginLimiter, refreshSession, revokeApiKey, startSession } from "../auth.ts";
import { displayBoard, parseProjectIds } from "../display.ts";
import { aiBlockReason, kickAi, pendingAiCount, promptPreview, reanalyzeEstimate, requeueMentions, retryPendingNow } from "../ai/sentiment.ts";
import { testAi } from "../ai/client.ts";
import { healthOf, markOk } from "../ai/health.ts";
import { aiUsageStats, deleteAiModelUsage } from "../ai/usage.ts";
import {
  aiSettingsView,
  cookieStatus,
  createAiProfile,
  deleteAiProfile,
  duplicateAiProfile,
  getBriefSchedule,
  listAiProfiles,
  profileForTest,
  updateAiProfile,
  getCollectSettings,
  getCookieHeader,
  saveWeiboCheck,
  getAlertRules,
  updateAlertRules,
  updateAiPricing,
  setCookie,
  updateAiSettings,
  updateBriefSchedule,
  updateCollectSettings,
  type AiSettingsPatch,
} from "../settings.ts";
import {
  aiFieldsOf,
  createProject,
  deleteProject,
  getProject,
  listProjects,
  rulesChanged,
  toProjectViews,
  updateProject,
  validateProjectInput,
} from "../collect/projects.ts";
import { createSource, deleteSource, getSource, listSources, sourceMode, toSourceView, updateSource, validateSourceInput } from "../collect/sources.ts";
import { collectorLastSeen, listCollectors } from "../collect/collectors.ts";
import { createManualMention, previewManual } from "../collect/manual.ts";
import { addToBlocklist, cleanBlocklist, findBlockedMentions, getGlobalBlocklist, purgeBlockedMentions, setGlobalBlocklist } from "../collect/blocklist.ts";
import { previewRule, rematchProject, runFeed, runProject } from "../collect/runner.ts";
import { RULE_LIMITS } from "../collect/matcher.ts";
import { executeSearch, http as baseHttp, throttled } from "../collect/search/index.ts";
import { fetchFeed, type ListConfig } from "../collect/fetchers.ts";
import { pendingContentCount } from "../collect/content.ts";
import { runningProjects, isSchedulerOn } from "../collect/state.ts";
import { hostKeyOf } from "../lib/pool.ts";
import {
  exportMentionsCsv,
  getMention,
  getMentionDetail,
  listMentions,
  listRuns,
  markAllRead,
  overview,
  projectStats,
  relatedMentions,
  sourceUsage,
  updateMention,
  type MentionPatch,
  getItemDetail,
  listItems,
} from "../queries.ts";
import { batchItems, batchMentions, deleteRuns } from "../manage.ts";
import { checkWeiboAccount } from "../collect/search/weibo-account.ts";
import { alertsOverview, evaluateAlerts, sendTestAlert } from "../alerts/engine.ts";
import { createBrief, parseBriefRequest, regenerateBrief } from "../brief/service.ts";
import { deleteBrief, getBrief, listBriefs } from "../brief/store.ts";
import { createChannel, deleteChannel, getChannel, listChannels, pushBrief, testChannel, updateChannel, validateChannelInput } from "../brief/push.ts";
import { AI_PRESETS, isOpinionLevel, isPlatform, isRegionTag, type BriefPeriod, type BriefScope, type ItemFilter, type MentionFilter, type Risk, type SentimentLabel } from "../../shared/types.ts";
import type { SourceRow } from "../collect/sources.ts";
import { mentionsXlsx } from "../report/exports.ts";
import { cleanPaperBase, paperLayoutUrl, parsePaperLayout, type PaperConfig } from "../collect/paper.ts";
import { fetchWeiboUser, type WeiboUserConfig } from "../collect/search/weibo-user.ts";
import { douyinAccountsOf, kuaishouAccountsOf, weiboAccountsOf, type DouyinUserConfig } from "../collect/official.ts";
import { beijingDay } from "../collect/projects.ts";

async function body(c: Context): Promise<Record<string, unknown>> {
  const v = await c.req.json().catch(() => null);
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function idParam(c: Context): number {
  const n = Number(c.req.param("id"));
  return Number.isInteger(n) && n > 0 ? n : 0;
}

function fail(c: Context, err: unknown, status: 400 | 404 | 409 = 400): Response {
  return c.json({ error: err instanceof Error ? err.message : String(err) }, status);
}

const missingProfile = (err: unknown) => err instanceof Error && err.message === "模型配置不存在";

const LABELS = new Set(["positive", "neutral", "negative", "pending"]);
const RISKS = new Set(["none", "low", "medium", "high"]);

/** 从查询参数解析列表筛选条件（管理后台与开放接口共用） */
export function parseFilter(q: (key: string) => string | undefined): MentionFilter {
  const f: MentionFilter = {};
  const days = Number(q("days"));
  if (Number.isFinite(days) && days > 0) f.days = Math.min(days, 3650);
  const since = q("since");
  if (since && !Number.isNaN(Date.parse(since))) f.since = new Date(since).toISOString();
  const until = q("until");
  if (until && !Number.isNaN(Date.parse(until))) f.until = new Date(until).toISOString();
  const label = q("label") ?? q("sentiment");
  if (label && LABELS.has(label)) f.label = label as SentimentLabel | "pending";
  const platform = q("platform");
  if (platform && isPlatform(platform)) f.platform = platform;
  const source = q("source") ?? q("sourceId");
  if (source) f.sourceId = source;
  const risk = q("risk");
  if (risk && RISKS.has(risk)) f.risk = risk as Risk;
  const relevance = q("relevance");
  if (relevance === "relevant" || relevance === "irrelevant" || relevance === "all") f.relevance = relevance;
  const state = q("state");
  if (state === "new" || state === "read" || state === "deleted") f.state = state;
  const runId = Number(q("runId") ?? q("run_id"));
  if (Number.isInteger(runId) && runId > 0) f.runId = runId;
  const aiStatus = q("aiStatus");
  if (aiStatus === "pending" || aiStatus === "done" || aiStatus === "failed" || aiStatus === "skipped") f.aiStatus = aiStatus;
  const text = q("q");
  if (text) f.q = text.slice(0, 100);
  const sort = q("sort");
  if (sort === "published" || sort === "matched" || sort === "score") f.sort = sort;
  const region = q("region");
  if (isRegionTag(region)) f.region = region;
  const media = q("media");
  if (media) f.media = media.slice(0, 40);
  const level = q("level");
  if (isOpinionLevel(level)) f.level = level;
  if (q("heavy") === "1") f.heavy = true;
  return f;
}

function sourceViews() {
  const usage = sourceUsage();
  return listSources().map((s) => toSourceView(s, usage.get(s.id) ?? { projectCount: 0, mentions7d: 0 }));
}

/** 「试抓」：按当前（未保存的）配置真的请求一次，不入库 */
async function testSource(raw: Record<string, unknown>): Promise<{ ok: boolean; items: unknown[]; error: string | null; ms: number }> {
  const t0 = Date.now();
  try {
    const prev = typeof raw.id === "string" ? getSource(raw.id) ?? undefined : undefined;
    const input = validateSourceInput({ ...raw, name: raw.name || "试抓" }, prev);
    const row: SourceRow = {
      id: prev?.id ?? "test",
      ...input,
      builtin: false,
      nextRunAt: null,
      lastRunAt: null,
      lastStatus: null,
      lastError: null,
      lastCount: 0,
      failStreak: 0,
    };
    let items;
    if (row.type === "paper") {
      items = await testPaper(row.config as unknown as PaperConfig);
    } else if (row.type === "weibo_user") {
      const cfg = row.config as unknown as WeiboUserConfig;
      const account = weiboAccountsOf(cfg)[0];
      if (!account) throw new Error("还没有可读取的微博账号（需要填 uid）");
      items = await fetchWeiboUser(throttled("weibo.com", 2_000), getCookieHeader("weibo"), account, { start: new Date(Date.now() - 30 * 86_400_000), end: new Date(), q: cfg.keywords?.[0] ?? null });
    } else if (row.type === "douyin_user") {
      const accounts = douyinAccountsOf(row.config as unknown as DouyinUserConfig);
      if (!accounts.length) throw new Error("还没有可读取的抖音账号（在「西藏专项设置 → 官方媒体」填上抖音 sec_uid）");
      return { ok: true, items: [], error: `已就绪（${accounts.length} 个抖音账号）：请在「数据工具 → 补采历史」发起任务，并运行本机采集器 node scripts/local-collector.mjs backfill`, ms: Date.now() - t0 };
    } else if (row.type === "kuaishou_user") {
      const accounts = kuaishouAccountsOf(row.config as unknown as DouyinUserConfig);
      if (!accounts.length) throw new Error("还没有可读取的快手账号（在「西藏专项设置 → 官方媒体」填上快手 eid）");
      return { ok: true, items: [], error: `已就绪（${accounts.length} 个快手账号）：请在「数据工具 → 补采历史」发起任务，并运行本机采集器 node scripts/local-collector.mjs backfill`, ms: Date.now() - t0 };
    } else if (sourceMode(row.type) === "search") {
      const query = typeof raw.query === "string" && raw.query.trim() ? raw.query.trim() : "";
      if (!query) throw new Error("请填写一个用来试抓的搜索词");
      items = await executeSearch(row, query, 10, () => undefined);
    } else {
      const cfg = row.config as unknown as ListConfig;
      items = await fetchFeed(throttled(hostKeyOf(cfg.url, "test"), 1_000, baseHttp()), row.type as "rss" | "html" | "json", cfg, 20);
    }
    return { ok: items.length > 0, items: items.slice(0, 20), error: items.length ? null : "没有抓到内容（选择器或字段映射可能不对）", ms: Date.now() - t0 };
  } catch (err) {
    return { ok: false, items: [], error: err instanceof Error ? err.message : String(err), ms: Date.now() - t0 };
  }
}

/** 数字报试抓：只读最近一期的第一版（列出稿件，不打开正文），确认地址配置正确 */
async function testPaper(cfg: PaperConfig) {
  const base = cleanPaperBase(cfg.baseUrl);
  const http = throttled(new URL(base).hostname, 500);
  for (const day of [beijingDay(new Date()), beijingDay(new Date(Date.now() - 86_400_000))]) {
    const url = paperLayoutUrl(base, day);
    const res = await http.text(url);
    if (res.status !== 200) continue;
    const layout = parsePaperLayout(res.body, url);
    if (layout.articles.length) return layout.articles.map((a) => ({ url: a.url, title: a.title, siteName: cfg.paperName, section: layout.pageName, platform: "paper" as const }));
  }
  throw new Error("最近两天的电子版第一版都没读到稿件，请检查地址（应为到 pc/ 为止的电子版地址）");
}

export function xlsxResponse(c: Context, buf: Buffer, fileName: string): Response {
  return c.body(new Uint8Array(buf), 200, {
    "content-type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(fileName.replace(/[\\/:*?"<>|]/g, "-"))}`,
  });
}

export function registerAdminRoutes(app: Hono): void {
  /* ---------- 登录 ---------- */
  app.get("/api/auth/status", (c) => c.json({ required: authRequired(), loggedIn: isLoggedIn(c) }));

  app.post("/api/auth/login", async (c) => {
    if (!authRequired()) return c.json({ ok: true });
    const wait = loginLimiter.take(`login:${clientIp(c)}`, 5, 60_000);
    if (wait) return c.json({ error: `尝试过于频繁，请 ${wait} 秒后再试` }, 429);
    const b = await body(c);
    if (!checkPassword(String(b.password ?? ""))) return c.json({ error: "密码不正确" }, 401);
    startSession(c);
    return c.json({ ok: true });
  });

  app.post("/api/auth/logout", (c) => {
    endSession(c);
    return c.json({ ok: true });
  });

  app.use("/api/*", async (c, next) => {
    if (c.req.path.startsWith("/api/auth/")) return next();
    if (!isLoggedIn(c)) return c.json({ error: "请先登录", needLogin: true }, 401);
    refreshSession(c);
    return next();
  });

  /* ---------- 总览与系统状态 ---------- */
  app.get("/api/overview", (c) => c.json(overview()));

  /** 展示模式（会议投屏、办公室副屏）：?days=7|14|30&projects=1,3,5 */
  app.get("/api/display", (c) => c.json(displayBoard({ days: Number(c.req.query("days")), projectIds: parseProjectIds(c.req.query("projects")) })));

  app.get("/api/system", (c) =>
    c.json({
      authRequired: authRequired(),
      scheduler: isSchedulerOn(),
      aiBlockReason: aiBlockReason(),
      aiHealth: listAiProfiles().map((p) => healthOf(p.id)),
      pendingAi: pendingAiCount(),
      pendingContent: pendingContentCount(),
      collectorLastSeen: collectorLastSeen(),
      collectors: listCollectors(getAlertRules().collector.minutes),
      time: new Date().toISOString(),
    }),
  );

  /* ---------- 项目 ---------- */
  app.get("/api/projects", (c) => c.json(toProjectViews(listProjects())));

  app.post("/api/projects", async (c) => {
    try {
      const p = createProject(validateProjectInput(await body(c)));
      rematchProject(p.id, 30);
      if (p.enabled) void runProject(p.id, "manual");
      return c.json(toProjectViews([getProject(p.id)!])[0]);
    } catch (err) {
      return fail(c, err);
    }
  });

  app.get("/api/projects/:id", (c) => {
    const p = getProject(idParam(c));
    return p ? c.json(toProjectViews([p])[0]) : fail(c, "项目不存在", 404);
  });

  app.put("/api/projects/:id", async (c) => {
    const prev = getProject(idParam(c));
    if (!prev) return fail(c, "项目不存在", 404);
    try {
      const input = validateProjectInput(await body(c), prev);
      const next = updateProject(prev.id, input);
      const rematched = rulesChanged(prev, next) ? rematchProject(next.id, 30) : 0;
      return c.json({ ...toProjectViews([next])[0], rematched });
    } catch (err) {
      return fail(c, err);
    }
  });

  app.delete("/api/projects/:id", (c) => {
    deleteProject(idParam(c));
    return c.json({ ok: true });
  });

  app.post("/api/projects/:id/run", (c) => {
    const p = getProject(idParam(c));
    if (!p) return fail(c, "项目不存在", 404);
    if (runningProjects.has(p.id)) return fail(c, "这个项目正在采集", 409);
    void runProject(p.id, "manual");
    return c.json({ started: true });
  });

  app.post("/api/projects/:id/rematch", async (c) => {
    const days = Number((await body(c)).days ?? 30);
    return c.json({ added: rematchProject(idParam(c), Math.min(Math.max(days || 30, 1), 365)) });
  });

  app.post("/api/projects/:id/reanalyze", async (c) => {
    const b = await body(c);
    // days：重新研判最近 N 天的全部内容（改了研判口径之后用）；不传时只重排研判失败、被跳过的
    const days = Math.floor(Number(b.days));
    if (Number.isFinite(days) && days > 0) {
      const since = new Date(Date.now() - Math.min(days, 365) * 86_400_000).toISOString();
      return c.json({ queued: requeueMentions({ projectId: idParam(c), since }) });
    }
    return c.json({ queued: requeueMentions({ projectId: idParam(c), onlyFailed: b.onlyFailed !== false }) });
  });

  app.get("/api/projects/:id/reanalyze-estimate", (c) => {
    const id = idParam(c);
    return getProject(id) ? c.json(reanalyzeEstimate(id)) : fail(c, "项目不存在", 404);
  });

  /** 项目设置「查看发给 AI 的提示词」：按表单里还没保存的内容拼出系统提示词，不调用模型 */
  app.post("/api/ai/prompt-preview", async (c) => {
    try {
      const b = await body(c);
      const prev = Number(b.projectId) ? getProject(Number(b.projectId)) : null;
      const str = (v: unknown, fallback: string, max: number) => (typeof v === "string" ? v.trim().slice(0, max) : fallback);
      const keywords = Array.isArray(b.keywords)
        ? b.keywords.map((k) => String(k).trim()).filter(Boolean).slice(0, RULE_LIMITS.entries)
        : prev?.keywords ?? [];
      const draft = { name: str(b.name, prev?.name ?? "", 40), description: str(b.description, prev?.description ?? "", 500), keywords, ...aiFieldsOf(b, prev ?? undefined) };
      return c.json(promptPreview(draft, prev?.id ?? null));
    } catch (err) {
      return fail(c, err);
    }
  });

  app.post("/api/projects/:id/read-all", (c) => c.json({ updated: markAllRead(idParam(c)) }));

  app.get("/api/projects/:id/stats", (c) => {
    const id = idParam(c);
    if (!getProject(id)) return fail(c, "项目不存在", 404);
    return c.json(projectStats(id, Number(c.req.query("days") ?? 30)));
  });

  app.get("/api/projects/:id/mentions", (c) => {
    const filter = parseFilter((k) => c.req.query(k));
    const fold = c.req.query("fold") !== "0";
    return c.json(listMentions(filter, { projectId: idParam(c), fold }, Number(c.req.query("page") ?? 1), Number(c.req.query("pageSize") ?? 30)));
  });

  app.get("/api/projects/:id/export.xlsx", (c) => {
    const p = getProject(idParam(c));
    if (!p) return fail(c, "项目不存在", 404);
    const buf = mentionsXlsx(parseFilter((k) => c.req.query(k)), { projectId: p.id, fold: c.req.query("fold") === "1" });
    return xlsxResponse(c, buf, `${p.name}-舆情-${new Date().toISOString().slice(0, 10)}.xlsx`);
  });

  app.get("/api/projects/:id/export.csv", (c) => {
    const p = getProject(idParam(c));
    if (!p) return fail(c, "项目不存在", 404);
    const csv = exportMentionsCsv(parseFilter((k) => c.req.query(k)), { projectId: p.id, fold: c.req.query("fold") === "1" });
    const name = encodeURIComponent(`${p.name}-舆情-${new Date().toISOString().slice(0, 10)}.csv`);
    return c.body(csv, 200, { "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename*=UTF-8''${name}` });
  });

  app.post("/api/rules/preview", async (c) => {
    try {
      const b = await body(c);
      const input = validateProjectInput({ name: "预览", ...b });
      return c.json(previewRule(input, Number(b.days ?? 30)));
    } catch (err) {
      return fail(c, err);
    }
  });

  /* ---------- 手动补录 ---------- */
  /** 粘贴链接后先抓一下标题、正文给人确认 */
  app.post("/api/manual/preview", async (c) => {
    try {
      return c.json(await previewManual((await body(c)).url));
    } catch (err) {
      return fail(c, err);
    }
  });

  app.post("/api/mentions/manual", async (c) => {
    try {
      const r = createManualMention(await body(c));
      return c.json({ ...r, mention: getMention(r.mentionId) });
    } catch (err) {
      return fail(c, err);
    }
  });

  /* ---------- 舆情条目 ---------- */
  app.get("/api/mentions", (c) => {
    const filter = parseFilter((k) => c.req.query(k));
    const projectId = Number(c.req.query("projectId") ?? 0) || null;
    return c.json(listMentions(filter, { projectId, fold: c.req.query("fold") !== "0" }, Number(c.req.query("page") ?? 1), Number(c.req.query("pageSize") ?? 30)));
  });

  // 注意：这几条固定路径要在 /api/mentions/:id 之前注册
  app.get("/api/mentions/export.csv", (c) => {
    const projectId = Number(c.req.query("projectId") ?? 0) || null;
    const csv = exportMentionsCsv(parseFilter((k) => c.req.query(k)), { projectId, fold: c.req.query("fold") === "1" });
    const name = encodeURIComponent(`采集结果-${new Date().toISOString().slice(0, 10)}.csv`);
    return c.body(csv, 200, { "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename*=UTF-8''${name}` });
  });

  app.get("/api/mentions/export.xlsx", (c) => {
    const projectId = Number(c.req.query("projectId") ?? 0) || null;
    const buf = mentionsXlsx(parseFilter((k) => c.req.query(k)), { projectId, fold: c.req.query("fold") === "1" });
    return xlsxResponse(c, buf, `采集结果-${new Date().toISOString().slice(0, 10)}.xlsx`);
  });

  app.post("/api/mentions/batch", async (c) => {
    try {
      const b = await body(c);
      return c.json({ changed: batchMentions(b.ids, b.action, b.score) });
    } catch (err) {
      return fail(c, err);
    }
  });

  app.delete("/api/mentions/:id", (c) => {
    const m = updateMention(idParam(c), { deleted: true });
    return m ? c.json(m) : fail(c, "条目不存在", 404);
  });

  app.get("/api/mentions/:id", (c) => {
    const m = getMentionDetail(idParam(c));
    return m ? c.json({ ...m, related: relatedMentions(m.id) }) : fail(c, "条目不存在", 404);
  });

  app.patch("/api/mentions/:id", async (c) => {
    try {
      const b = await body(c);
      const patch: MentionPatch = {};
      if (b.state === "new" || b.state === "read") patch.state = b.state;
      if ("manualScore" in b) patch.manualScore = b.manualScore === null ? null : Number(b.manualScore);
      if ("manualRelevant" in b) patch.manualRelevant = b.manualRelevant === null ? null : Boolean(b.manualRelevant);
      if ("note" in b) patch.note = b.note === null ? null : String(b.note);
      const m = updateMention(idParam(c), patch);
      return m ? c.json(m) : fail(c, "条目不存在", 404);
    } catch (err) {
      return fail(c, err);
    }
  });

  app.post("/api/mentions/:id/reanalyze", (c) => c.json({ queued: requeueMentions({ mentionId: idParam(c) }) }));

  /* ---------- 内容库 ---------- */
  app.get("/api/items", (c) => {
    const q = (k: string) => c.req.query(k);
    const f: ItemFilter = {};
    if (q("q")) f.q = q("q")!.slice(0, 100);
    if (q("source")) f.sourceId = q("source");
    const platform = q("platform");
    if (platform && isPlatform(platform)) f.platform = platform;
    const days = Number(q("days"));
    if (Number.isFinite(days) && days > 0) f.days = Math.min(days, 3650);
    const matched = q("matched");
    if (matched === "yes" || matched === "none") f.matched = matched;
    const projectId = Number(q("projectId"));
    if (Number.isInteger(projectId) && projectId > 0) f.projectId = projectId;
    const runId = Number(q("runId"));
    if (Number.isInteger(runId) && runId > 0) f.runId = runId;
    const cs = q("contentStatus");
    if (cs && ["none", "pending", "ok", "failed", "skipped"].includes(cs)) f.contentStatus = cs;
    return c.json(listItems(f, Number(q("page") ?? 1), Number(q("pageSize") ?? 30)));
  });

  app.post("/api/items/batch", async (c) => {
    try {
      const b = await body(c);
      return c.json({ changed: batchItems(b.ids, b.action) });
    } catch (err) {
      return fail(c, err);
    }
  });

  app.get("/api/items/:id", (c) => {
    const item = getItemDetail(idParam(c));
    return item ? c.json(item) : fail(c, "内容不存在", 404);
  });

  /* ---------- 信息源 ---------- */
  app.get("/api/sources", (c) => c.json(sourceViews()));

  app.post("/api/sources", async (c) => {
    try {
      const s = createSource(validateSourceInput(await body(c)));
      if (sourceMode(s.type) === "feed" && s.enabled) void runFeed(s.id, "manual");
      return c.json(sourceViews().find((v) => v.id === s.id));
    } catch (err) {
      return fail(c, err);
    }
  });

  app.put("/api/sources/:id", async (c) => {
    const prev = getSource(c.req.param("id"));
    if (!prev) return fail(c, "信息源不存在", 404);
    try {
      updateSource(prev.id, validateSourceInput(await body(c), prev));
      return c.json(sourceViews().find((v) => v.id === prev.id));
    } catch (err) {
      return fail(c, err);
    }
  });

  app.delete("/api/sources/:id", (c) => {
    try {
      deleteSource(c.req.param("id"));
      return c.json({ ok: true });
    } catch (err) {
      return fail(c, err);
    }
  });

  app.post("/api/sources/test", async (c) => c.json(await testSource(await body(c))));

  app.post("/api/sources/:id/run", (c) => {
    const s = getSource(c.req.param("id"));
    if (!s) return fail(c, "信息源不存在", 404);
    if (sourceMode(s.type) !== "feed") return fail(c, "搜索型信息源跟随项目采集，请在项目里点「立即采集」");
    void runFeed(s.id, "manual");
    return c.json({ started: true });
  });

  /* ---------- 设置 ---------- */
  app.get("/api/settings", (c) => c.json({ ai: aiSettingsView(), collect: getCollectSettings(), blocklist: getGlobalBlocklist(), cookies: cookieStatus(), presets: AI_PRESETS }));

  app.put("/api/settings/ai", async (c) => {
    try {
      const r = updateAiSettings((await body(c)) as AiSettingsPatch);
      kickAi();
      return c.json(r);
    } catch (err) {
      return fail(c, err);
    }
  });

  /** 测试一套模型：profileId 指定已保存的（不传是研判主模型），profile 传表单上还没保存的参数（密钥留空沿用已保存的） */
  app.post("/api/settings/ai/test", async (c) => {
    try {
      const { profile, saved } = profileForTest(await body(c));
      const r = await testAi(profile);
      // 测的就是已保存的配置且连通了：解除它的冷却
      if (saved && r.ok) markOk(profile.id);
      return c.json({ ...r, profileName: profile.name });
    } catch (err) {
      return fail(c, err);
    }
  });

  /* 多套模型配置：新增、修改（密钥留空不改）、复制、删除（场景里引用的一并移除） */
  app.post("/api/settings/ai/profiles", async (c) => {
    try {
      return c.json(createAiProfile(await body(c)));
    } catch (err) {
      return fail(c, err, missingProfile(err) ? 404 : 400);
    }
  });

  app.put("/api/settings/ai/profiles/:id", async (c) => {
    try {
      return c.json(updateAiProfile(c.req.param("id"), await body(c)));
    } catch (err) {
      return fail(c, err, missingProfile(err) ? 404 : 400);
    }
  });

  app.post("/api/settings/ai/profiles/:id/duplicate", (c) => {
    try {
      return c.json(duplicateAiProfile(c.req.param("id")));
    } catch (err) {
      return fail(c, err, missingProfile(err) ? 404 : 400);
    }
  });

  app.delete("/api/settings/ai/profiles/:id", (c) => {
    try {
      return c.json(deleteAiProfile(c.req.param("id")));
    } catch (err) {
      return fail(c, err, missingProfile(err) ? 404 : 400);
    }
  });

  app.get("/api/ai/usage", (c) => c.json(aiUsageStats(Number(c.req.query("days") ?? 7))));

  app.post("/api/ai/retry-pending", (c) => c.json({ ok: true, ...retryPendingNow() }));

  app.delete("/api/ai/usage/model", (c) => {
    const model = (c.req.query("model") ?? "").trim();
    if (!model) return c.json({ error: "缺少 model 参数" }, 400);
    const deleted = deleteAiModelUsage(model);
    updateAiPricing({ models: { [model]: null } });
    return c.json({ ok: true, deleted });
  });

  app.put("/api/settings/ai-pricing", async (c) => {
    try {
      return c.json(updateAiPricing(await body(c)));
    } catch (err) {
      return fail(c, err);
    }
  });

  app.put("/api/settings/collect", async (c) => {
    const b = await body(c);
    return c.json(
      updateCollectSettings({
        ...(b.defaultIntervalHours !== undefined ? { defaultIntervalHours: Number(b.defaultIntervalHours) } : {}),
        ...(b.resultsPerQuery !== undefined ? { resultsPerQuery: Number(b.resultsPerQuery) } : {}),
        ...(b.fetchFallback !== undefined ? { fetchFallback: Boolean(b.fetchFallback) } : {}),
        ...(b.retentionDays !== undefined ? { retentionDays: Number(b.retentionDays) } : {}),
      }),
    );
  });

  /* ---------- 作者 / 域名黑名单 ---------- */
  app.put("/api/settings/blocklist", async (c) => {
    try {
      return c.json(setGlobalBlocklist(await body(c)));
    } catch (err) {
      return fail(c, err);
    }
  });

  /** 已收录的舆情里来自这些作者 / 网站的（projectId 为空时看全部项目） */
  app.post("/api/blocklist/matches", async (c) => {
    try {
      const b = await body(c);
      return c.json(findBlockedMentions(cleanBlocklist(b), Number(b.projectId) || null));
    } catch (err) {
      return fail(c, err);
    }
  });

  /** 把已收录的这些舆情移到回收站 */
  app.post("/api/blocklist/purge", async (c) => {
    try {
      const b = await body(c);
      return c.json({ changed: purgeBlockedMentions(cleanBlocklist(b), Number(b.projectId) || null) });
    } catch (err) {
      return fail(c, err);
    }
  });

  /** 从舆情详情里屏蔽某个作者或网站：scope = global（全局）或 project；purge 时把已收录的也移到回收站 */
  app.post("/api/blocklist/add", async (c) => {
    try {
      const b = await body(c);
      const entry = { author: typeof b.author === "string" ? b.author : null, domain: typeof b.domain === "string" ? b.domain : null };
      if (!entry.author && !entry.domain) return fail(c, "请指定要屏蔽的作者或网站");
      const one = cleanBlocklist({ authors: entry.author ? [entry.author] : [], domains: entry.domain ? [entry.domain] : [] });
      let projectId: number | null = null;
      if (b.scope === "project") {
        const prev = getProject(Number(b.projectId));
        if (!prev) return fail(c, "项目不存在", 404);
        const next = addToBlocklist({ authors: prev.blockedAuthors, domains: prev.blockedDomains }, entry);
        updateProject(prev.id, validateProjectInput({ ...prev, blockedAuthors: next.authors, blockedDomains: next.domains }, prev));
        projectId = prev.id;
      } else {
        setGlobalBlocklist(addToBlocklist(getGlobalBlocklist(), entry));
      }
      const purged = b.purge ? purgeBlockedMentions(one, projectId) : 0;
      return c.json({ ok: true, purged });
    } catch (err) {
      return fail(c, err);
    }
  });

  app.post("/api/settings/cookies/test", async (c) => {
    const before = cookieStatus().weibo;
    if (!before.configured) return fail(c, "还没有保存微博 Cookie");
    const r = await checkWeiboAccount(baseHttp(), getCookieHeader("weibo"));
    return c.json(saveWeiboCheck({ ...r, checkedAt: new Date().toISOString(), via: "manual" }, before.updatedAt));
  });

  app.put("/api/settings/cookies", async (c) => {
    try {
      const b = await body(c);
      return c.json(setCookie("weibo", String(b.weibo ?? "")));
    } catch (err) {
      return fail(c, err);
    }
  });

  /* ---------- 开放接口密钥 ---------- */
  app.get("/api/apikeys", (c) => c.json(listApiKeys()));

  app.post("/api/apikeys", async (c) => {
    try {
      const b = await body(c);
      const scopes = (Array.isArray(b.scopes) ? b.scopes : ["read"]).map(String) as ("read" | "ingest")[];
      const projectIds = Array.isArray(b.projectIds) && b.projectIds.length ? b.projectIds.map(Number).filter((n) => Number.isInteger(n) && n > 0) : null;
      return c.json(createApiKey({ name: String(b.name ?? ""), scopes, projectIds }));
    } catch (err) {
      return fail(c, err);
    }
  });

  app.post("/api/apikeys/:id/revoke", (c) => {
    revokeApiKey(idParam(c));
    return c.json({ ok: true });
  });

  app.delete("/api/apikeys/:id", (c) => {
    deleteApiKey(idParam(c));
    return c.json({ ok: true });
  });

  /* ---------- 舆情简报 ---------- */
  app.get("/api/briefs", (c) => {
    const q = (k: string) => c.req.query(k);
    const scope = q("scope") === "all" || q("scope") === "project" ? (q("scope") as BriefScope) : undefined;
    const period = q("period") === "daily" || q("period") === "weekly" ? (q("period") as BriefPeriod) : undefined;
    return c.json(listBriefs({ scope, period, projectId: Number(q("projectId") ?? 0) || null }, Number(q("page") ?? 1), Number(q("pageSize") ?? 20)));
  });

  app.post("/api/briefs", async (c) => {
    try {
      return c.json(createBrief(parseBriefRequest(await body(c), "manual")));
    } catch (err) {
      return fail(c, err);
    }
  });

  app.get("/api/briefs/:id", (c) => {
    const v = getBrief(idParam(c));
    return v ? c.json(v) : fail(c, "简报不存在", 404);
  });

  app.delete("/api/briefs/:id", (c) => c.json({ ok: deleteBrief(idParam(c)) }));

  app.post("/api/briefs/:id/regenerate", (c) => {
    try {
      const v = regenerateBrief(idParam(c));
      return v ? c.json(v) : fail(c, "简报不存在", 404);
    } catch (err) {
      return fail(c, err, 409);
    }
  });

  app.post("/api/briefs/:id/push", async (c) => {
    const b = await body(c);
    const ids = Array.isArray(b.channelIds) ? b.channelIds.map(Number).filter((n) => Number.isInteger(n) && n > 0) : null;
    if (ids && !ids.length) return fail(c, "请选择要推送的渠道");
    try {
      return c.json({ results: await pushBrief(idParam(c), ids) });
    } catch (err) {
      return fail(c, err);
    }
  });

  app.get("/api/briefs/:id/export.md", (c) => {
    const v = getBrief(idParam(c));
    if (!v || v.status !== "ready") return fail(c, "简报不存在或还没生成好", 404);
    const name = encodeURIComponent(`${v.title.replace(/[\\/:*?"<>|]/g, "-")}.md`);
    return c.body(v.markdown, 200, { "content-type": "text/markdown; charset=utf-8", "content-disposition": `attachment; filename*=UTF-8''${name}` });
  });

  app.get("/api/brief-channels", (c) => c.json(listChannels()));

  app.post("/api/brief-channels", async (c) => {
    try {
      return c.json(createChannel(validateChannelInput(await body(c))));
    } catch (err) {
      return fail(c, err);
    }
  });

  app.put("/api/brief-channels/:id", async (c) => {
    const prev = getChannel(idParam(c));
    if (!prev) return fail(c, "渠道不存在", 404);
    try {
      return c.json(updateChannel(prev.id, validateChannelInput(await body(c), prev)));
    } catch (err) {
      return fail(c, err);
    }
  });

  app.delete("/api/brief-channels/:id", (c) => c.json({ ok: deleteChannel(idParam(c)) }));

  app.post("/api/brief-channels/:id/test", async (c) => {
    try {
      return c.json(await testChannel(idParam(c)));
    } catch (err) {
      return fail(c, err);
    }
  });

  /* ---------- 实时预警 ---------- */
  app.get("/api/alerts", (c) => c.json(alertsOverview()));

  app.put("/api/settings/alerts", async (c) => {
    const rules = updateAlertRules(await body(c));
    // 改了规则立即检查一次，不用等下一轮
    await evaluateAlerts();
    return c.json(rules);
  });

  app.post("/api/alerts/test", async (c) => {
    const results = await sendTestAlert();
    if (!results.length) return fail(c, "还没有接收系统预警的渠道：在下面的推送渠道里勾选「系统预警」");
    return c.json({ results });
  });

  app.get("/api/settings/brief", (c) => c.json(getBriefSchedule()));

  app.put("/api/settings/brief", async (c) => {
    try {
      return c.json(updateBriefSchedule(await body(c)));
    } catch (err) {
      return fail(c, err);
    }
  });

  /* ---------- 采集记录 ---------- */
  app.get("/api/runs", (c) =>
    c.json(
      listRuns(
        { projectId: Number(c.req.query("projectId") ?? 0) || undefined, sourceId: c.req.query("sourceId") || undefined, status: c.req.query("status") || undefined },
        Number(c.req.query("page") ?? 1),
        Number(c.req.query("pageSize") ?? 30),
      ),
    ),
  );

  /** 批量删除采集记录：{ ids: [1, 2] } → { deleted, running }（进行中的跳过）；采集到的内容和舆情不受影响 */
  app.post("/api/runs/batch-delete", async (c) => {
    try {
      return c.json(deleteRuns((await body(c)).ids));
    } catch (err) {
      return fail(c, err);
    }
  });

  app.delete("/api/runs/:id", (c) => {
    const r = deleteRuns([idParam(c)]);
    if (r.running) return fail(c, "这一轮采集还在进行，结束后才能删除", 409);
    return r.deleted ? c.json(r) : fail(c, "采集记录不存在", 404);
  });
}
