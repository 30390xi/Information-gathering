/**
 * 信息雷达 API。
 *
 * 两套作用域共用同一批处理函数：
 *   - /api/radar/*     站级（管理员）：owner = NULL，可用全部搜索源、自定义信息源与 Webhook；
 *   - /api/me/radar/*  个人（登录用户）：owner = 用户 id，受配额限制，通知走「账号与通知」里的个人渠道。
 * 鉴权由 routes.ts 的总中间件完成（/api/me/* 要求登录，其余要求管理员）。
 */
import type { Context, Hono } from "hono";
import { identityOf } from "../auth.ts";
import { config, isPublicSite } from "../config.ts";
import { run } from "../db.ts";
import { limitUserAction } from "../security.ts";
import { addCustomRssSource, deleteCustomSource, runSource } from "../collectors/index.ts";
import { CATEGORY_KEYS, CATEGORY_LABEL, KIND_LABEL, KIND_ORDER, isCategory, isContentKind } from "../../shared/taxonomy.ts";
import { CONDITION_TYPES, RULE_LIMITS, TEXT_FIELDS, normalizeScope, validateRule } from "../../shared/radar-rule.ts";
import { SEARCH_INTERVAL_OPTIONS } from "../../shared/radar-types.ts";
import { aiReady, getAiSettings } from "../enrich/ai-settings.ts";
import { rebuildSearchIndex } from "./fts.ts";
import { isSourceProfile } from "./ingest.ts";
import { backfillMonitor, previewRule, searchLibrary } from "./matcher.ts";
import {
  createMonitor,
  getMonitorView,
  listMonitorViews,
  monitorQuota,
  removeMonitor,
  scheduleMonitorNow,
  telegramReady,
  toggleMonitor,
  updateMonitor,
  type MonitorScope,
} from "./monitors.ts";
import { sendTestNotification } from "./notify.ts";
import { listRadarProviders } from "./providers.ts";
import { kickRadarScheduler } from "./scheduler.ts";
import { hitOwnedBy, listHits, listSources, markAllRead, overview, setHitState, type HitFilter } from "./service.ts";
import { getMonitor } from "./store.ts";
import { testSourceConfig } from "./collectors.ts";

type ScopeResolver = (c: Context) => MonitorScope | null;

const siteScope: ScopeResolver = () => ({ owner: null, personal: false });
const personalScope: ScopeResolver = (c) => {
  const id = identityOf(c);
  return id.user ? { owner: id.user.id, personal: isPublicSite } : null;
};

async function body(c: Context): Promise<Record<string, unknown>> {
  const v = await c.req.json().catch(() => null);
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function idParam(c: Context, name = "id"): number {
  const n = Number(c.req.param(name));
  return Number.isInteger(n) && n > 0 ? n : 0;
}

function throttle(c: Context, scope: MonitorScope, action: string, limit: number): Response | null {
  return scope.owner === null ? null : limitUserAction(c, scope.owner, `radar:${action}`, limit, 60_000);
}

function mount(app: Hono, base: string, resolve: ScopeResolver): void {
  const scoped = (handler: (c: Context, scope: MonitorScope) => Response | Promise<Response>) => async (c: Context) => {
    const scope = resolve(c);
    if (!scope) return c.json({ error: "需要登录", needLogin: true }, 401);
    return handler(c, scope);
  };

  app.get(`${base}/meta`, scoped((c, scope) => {
    const providers = listRadarProviders().filter((p) => !scope.personal || p.personalAllowed);
    return c.json({
      scope: scope.owner === null ? "site" : "personal",
      providers,
      sources: listSources({ includeSearch: scope.owner === null, enabledOnly: scope.owner !== null }),
      categories: CATEGORY_KEYS.map((key) => ({ key, label: CATEGORY_LABEL[key] ?? key })),
      kinds: KIND_ORDER.map((key) => ({ key, label: KIND_LABEL[key] ?? key })),
      conditionTypes: CONDITION_TYPES,
      textFields: TEXT_FIELDS,
      limits: RULE_LIMITS,
      intervalOptions: SEARCH_INTERVAL_OPTIONS,
      quota: monitorQuota(scope),
      aiReady: aiReady(getAiSettings()),
      telegramReady: telegramReady(),
      publicBaseUrl: config.publicBaseUrl || null,
    });
  }));

  app.get(`${base}/overview`, scoped((c, scope) => c.json(overview(scope.owner))));

  app.get(`${base}/monitors`, scoped((c, scope) => c.json({ monitors: listMonitorViews(scope.owner) })));

  app.post(`${base}/monitors`, scoped(async (c, scope) => {
    const limited = throttle(c, scope, "save", 20);
    if (limited) return limited;
    const b = await body(c);
    const res = createMonitor(b.monitor ?? b, scope, { backfillDays: b.backfillDays === undefined ? 7 : Number(b.backfillDays) });
    if (!res.ok) return c.json({ error: res.errors[0]?.message ?? "保存失败", errors: res.errors }, res.status);
    kickRadarScheduler();
    return c.json({ monitor: res.monitor, warnings: res.warnings, backfill: res.backfill }, 201);
  }));

  app.get(`${base}/monitors/:id`, scoped((c, scope) => {
    const m = getMonitorView(idParam(c), scope.owner);
    return m ? c.json({ monitor: m }) : c.json({ error: "监控任务不存在" }, 404);
  }));

  app.put(`${base}/monitors/:id`, scoped(async (c, scope) => {
    const limited = throttle(c, scope, "save", 20);
    if (limited) return limited;
    const b = await body(c);
    const res = updateMonitor(idParam(c), b.monitor ?? b, scope, { backfillDays: b.backfillDays === undefined ? undefined : Number(b.backfillDays) });
    if (!res.ok) return c.json({ error: res.errors[0]?.message ?? "保存失败", errors: res.errors }, res.status);
    kickRadarScheduler();
    return c.json({ monitor: res.monitor, warnings: res.warnings, backfill: res.backfill });
  }));

  app.patch(`${base}/monitors/:id`, scoped(async (c, scope) => {
    const b = await body(c);
    if (typeof b.enabled !== "boolean") return c.json({ error: "只支持修改 enabled" }, 400);
    const m = toggleMonitor(idParam(c), scope, b.enabled);
    return m ? c.json({ monitor: m }) : c.json({ error: "监控任务不存在" }, 404);
  }));

  app.delete(`${base}/monitors/:id`, scoped((c, scope) => (removeMonitor(idParam(c), scope) ? c.json({ ok: true }) : c.json({ error: "监控任务不存在" }, 404))));

  app.post(`${base}/monitors/:id/run`, scoped((c, scope) => {
    const limited = throttle(c, scope, "run", 6);
    if (limited) return limited;
    const n = scheduleMonitorNow(idParam(c), scope);
    if (n < 0) return c.json({ error: "监控任务不存在" }, 404);
    kickRadarScheduler();
    return c.json({ ok: true, scheduled: n });
  }));

  app.post(`${base}/monitors/:id/backfill`, scoped(async (c, scope) => {
    const limited = throttle(c, scope, "backfill", 4);
    if (limited) return limited;
    const id = idParam(c);
    if (!getMonitor(id, scope.owner)) return c.json({ error: "监控任务不存在" }, 404);
    const days = Math.min(Math.max(Number((await body(c)).days ?? 7), 1), 90);
    return c.json({ ok: true, ...backfillMonitor(id, days) });
  }));

  app.post(`${base}/monitors/:id/test-notify`, scoped(async (c, scope) => {
    const limited = throttle(c, scope, "test-notify", 3);
    if (limited) return limited;
    const m = getMonitor(idParam(c), scope.owner);
    if (!m) return c.json({ error: "监控任务不存在" }, 404);
    try {
      await sendTestNotification(m);
      return c.json({ ok: true });
    } catch (err) {
      return c.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400);
    }
  }));

  const filterOf = (v: string | undefined): HitFilter => (["new", "all", "suppressed", "dismissed", "everything"].includes(v ?? "") ? (v as HitFilter) : "all");

  app.get(`${base}/monitors/:id/hits`, scoped((c, scope) => {
    const id = idParam(c);
    if (!getMonitor(id, scope.owner)) return c.json({ error: "监控任务不存在" }, 404);
    return c.json(listHits(scope.owner, { monitorId: id, filter: filterOf(c.req.query("state")), limit: Number(c.req.query("limit") ?? 30), before: Number(c.req.query("before")) || null }));
  }));

  app.get(`${base}/hits`, scoped((c, scope) =>
    c.json(listHits(scope.owner, { filter: filterOf(c.req.query("state")), limit: Number(c.req.query("limit") ?? 30), before: Number(c.req.query("before")) || null })),
  ));

  app.post(`${base}/monitors/:id/hits/read-all`, scoped((c, scope) => {
    const id = idParam(c);
    if (!getMonitor(id, scope.owner)) return c.json({ error: "监控任务不存在" }, 404);
    return c.json({ ok: true, changed: markAllRead(scope.owner, id) });
  }));

  app.post(`${base}/hits/read-all`, scoped((c, scope) => c.json({ ok: true, changed: markAllRead(scope.owner) })));

  app.patch(`${base}/hits/:id`, scoped(async (c, scope) => {
    const hit = hitOwnedBy(idParam(c), scope.owner);
    if (!hit) return c.json({ error: "命中记录不存在" }, 404);
    const state = (await body(c)).state;
    if (state !== "new" && state !== "read" && state !== "dismissed") return c.json({ error: "state 只能是 new / read / dismissed" }, 400);
    setHitState(hit.id, state);
    return c.json({ ok: true });
  }));

  app.post(`${base}/preview`, scoped(async (c, scope) => {
    const limited = throttle(c, scope, "preview", 30);
    if (limited) return limited;
    const b = await body(c);
    const rule = validateRule(b.rule);
    if (!rule.ok) return c.json({ error: rule.errors[0]?.message ?? "规则无效", errors: rule.errors }, 400);
    return c.json(previewRule(rule.rule, normalizeScope(b.sources), { days: Number(b.days ?? 7), sampleLimit: Number(b.limit ?? 30), excludeSearch: scope.owner !== null }));
  }));

  app.get(`${base}/search`, scoped((c, scope) => {
    const limited = throttle(c, scope, "search", 40);
    if (limited) return limited;
    const q = (c.req.query("q") ?? "").trim().slice(0, 200);
    if (!q) return c.json({ error: "请输入检索词" }, 400);
    const daysRaw = c.req.query("days");
    const days = daysRaw === "all" ? null : Math.min(Math.max(Number(daysRaw ?? 30) || 30, 1), 3650);
    const sources = c.req.query("sources");
    return c.json(searchLibrary(q, {
      days,
      limit: Math.min(Math.max(Number(c.req.query("limit") ?? 30), 1), 100),
      offset: Math.max(Number(c.req.query("offset") ?? 0), 0),
      sort: c.req.query("sort") === "time" ? "time" : "relevance",
      excludeSearch: scope.owner !== null,
      scope: sources ? normalizeScope({ mode: "include", ids: sources.split(",") }) : undefined,
    }));
  }));
}

/** 只有管理员能用的：自定义信息源与索引维护。 */
function mountSiteOnly(app: Hono): void {
  app.get("/api/radar/sources", (c) => c.json({ sources: listSources({ includeSearch: true, enabledOnly: false }) }));

  app.post("/api/radar/sources/test", async (c) => {
    const b = await body(c);
    const kind = String(b.kind ?? "");
    const cfg = b.config && typeof b.config === "object" ? (b.config as Record<string, unknown>) : {};
    return c.json(await testSourceConfig(kind, kind === "rss" && typeof cfg.url === "string" ? { feeds: [{ id: "test", url: cfg.url, limit: 20 }] } : cfg));
  });

  app.post("/api/radar/sources", async (c) => {
    const b = await body(c);
    const name = String(b.name ?? "").trim().slice(0, 80);
    const kind = String(b.kind ?? "rss");
    const profile = isSourceProfile(b.profile) ? b.profile : "generic";
    const intervalSec = Math.min(Math.max(Math.round(Number(b.intervalSec ?? 1800)) || 1800, 60), 7 * 86_400);
    const cfg = b.config && typeof b.config === "object" && !Array.isArray(b.config) ? (b.config as Record<string, unknown>) : {};
    const url = String(cfg.url ?? b.url ?? "").trim();
    if (!name) return c.json({ error: "请填写信息源名称" }, 400);
    if (!/^https?:\/\//i.test(url)) return c.json({ error: "请填写合法的 http(s) 地址" }, 400);
    const categoryHint = typeof cfg.categoryHint === "string" && isCategory(cfg.categoryHint) ? cfg.categoryHint : undefined;
    const kindHint = typeof cfg.kindHint === "string" && isContentKind(cfg.kindHint) ? cfg.kindHint : undefined;
    let id: string;
    if (kind === "rss") {
      id = addCustomRssSource({ name, url, intervalSec, profile, categoryHint, kindHint });
    } else if (kind === "html" || kind === "json") {
      if (kind === "html" && !String(cfg.itemSelector ?? "").trim()) return c.json({ error: "网页源必须填写条目选择器" }, 400);
      if (kind === "json") {
        const fm = cfg.fieldMap as Record<string, unknown> | undefined;
        if (!fm || !fm.title || !fm.url) return c.json({ error: "JSON 源的字段映射至少要有 title 和 url" }, 400);
      }
      const prefix = kind === "html" ? "web-" : "api-";
      const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 32) || String(Date.now());
      id = prefix + slug;
      const stored = { ...cfg, url, ...(categoryHint ? { categoryHint } : {}), ...(kindHint ? { kindHint } : {}) };
      run(
        `INSERT INTO sources (id, name, kind, enabled, config, interval_sec, created_at, profile) VALUES (?, ?, ?, 1, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET name = excluded.name, config = excluded.config, interval_sec = excluded.interval_sec, enabled = 1, profile = excluded.profile`,
        id, name, kind, JSON.stringify(stored), intervalSec, new Date().toISOString(), profile,
      );
    } else {
      return c.json({ error: "类型只能是 rss / html / json" }, 400);
    }
    const summary = await runSource(id).catch((err) => ({ status: "failed", error: err instanceof Error ? err.message : String(err), fetched: 0, inserted: 0 }));
    return c.json({ ok: true, id, summary }, 201);
  });

  app.patch("/api/radar/sources/:id", async (c) => {
    const id = c.req.param("id");
    const b = await body(c);
    const sets: string[] = [];
    const params: (string | number)[] = [];
    if (b.profile !== undefined) {
      if (!isSourceProfile(b.profile)) return c.json({ error: "profile 只能是 freebie 或 generic" }, 400);
      if (id.startsWith("search-")) return c.json({ error: "主动搜索源固定走通用管线" }, 400);
      sets.push("profile = ?");
      params.push(b.profile);
    }
    if (typeof b.enabled === "boolean") {
      sets.push("enabled = ?");
      params.push(b.enabled ? 1 : 0);
    }
    if (b.intervalSec !== undefined) {
      const n = Math.round(Number(b.intervalSec));
      if (!Number.isFinite(n) || n < 60) return c.json({ error: "采集间隔不能少于 60 秒" }, 400);
      sets.push("interval_sec = ?");
      params.push(Math.min(n, 7 * 86_400));
    }
    if (!sets.length) return c.json({ error: "没有可修改的字段" }, 400);
    const res = run(`UPDATE sources SET ${sets.join(", ")} WHERE id = ?`, ...params, id);
    return res.changes ? c.json({ ok: true }) : c.json({ error: "信息源不存在" }, 404);
  });

  app.delete("/api/radar/sources/:id", (c) => {
    const res = deleteCustomSource(c.req.param("id"));
    return res.ok ? c.json({ ok: true }) : c.json({ error: res.error }, 400);
  });

  app.post("/api/radar/index/rebuild", (c) => {
    const t0 = Date.now();
    const n = rebuildSearchIndex();
    return c.json({ ok: true, indexed: n, elapsedMs: Date.now() - t0 });
  });
}

export function registerRadarRoutes(app: Hono): void {
  mountSiteOnly(app);
  mount(app, "/api/radar", siteScope);
  mount(app, "/api/me/radar", personalScope);
}
