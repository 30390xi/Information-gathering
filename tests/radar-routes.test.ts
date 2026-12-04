import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { createServer, type Server } from "node:http";
import { Hono } from "hono";

process.env.DATABASE_PATH = ":memory:";
process.env.SITE_MODE = "selfhost";
process.env.ADMIN_TOKEN = "";
process.env.TELEGRAM_BOT_TOKEN = "";
process.env.RATE_LIMIT_ENABLED = "false";

const { migrate, run, get, closeDb } = await import("../src/server/db.ts");
const { ensureSources, ingestItems } = await import("../src/server/collectors/index.ts");
const { registerApi } = await import("../src/server/routes.ts");
type HitView = import("../src/shared/radar-types.ts").HitView;
type MonitorView = import("../src/shared/radar-types.ts").MonitorView;
type PreviewResult = import("../src/shared/radar-types.ts").PreviewResult;

const app = new Hono();
let server: Server;
let base = "";

const json = (method: string, payload: unknown) => ({ method, headers: { "content-type": "application/json" }, body: JSON.stringify(payload) });
async function call<T>(path: string, init?: RequestInit): Promise<{ status: number; body: T }> {
  const res = await app.request(path, init);
  return { status: res.status, body: (await res.json()) as T };
}

const PAGE = `<!doctype html><html><body>
  <div class="list">
    <article class="row"><h3><a href="/news/101">華為發佈全新折疊屏</a></h3><span class="t" title="2026-12-03 09:30">今天</span><p>旗艦機型亮相</p></article>
    <article class="row"><h3><a href="/news/102">本地新闻：地铁新线开通</a></h3><span class="t" title="2026-12-02 18:00">昨天</span></article>
  </div></body></html>`;

before(async () => {
  migrate();
  ensureSources();
  registerApi(app);
  run("INSERT INTO sources (id, name, kind, enabled, config, interval_sec, created_at, profile) VALUES ('rss-api', 'API 测试源', 'rss', 1, '{}', 3600, ?, 'generic')", new Date().toISOString());
  server = createServer((req, res) => {
    if (req.url === "/list") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(PAGE);
    } else {
      res.writeHead(404);
      res.end("nope");
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  base = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  closeDb();
});

test("元信息：列出内置搜索源（微博未配置 Cookie 时不可用）与信息源", async () => {
  const { status, body } = await call<{ scope: string; providers: { id: string; available: boolean }[]; sources: { id: string; profile: string }[]; quota: { maxMonitors: number | null } }>("/api/radar/meta");
  assert.equal(status, 200);
  assert.equal(body.scope, "site");
  const ids = body.providers.map((p) => p.id);
  for (const id of ["gnews", "gnews-en", "bingnews", "hn", "github", "bili", "weibo"]) assert.ok(ids.includes(id), id);
  assert.ok(ids.includes("external:searchgal"), "已启用的外部检索插件可作为主动搜索源");
  assert.equal(body.providers.find((p) => p.id === "weibo")!.available, false);
  assert.equal(body.sources.find((s) => s.id === "rss-api")!.profile, "generic");
  assert.equal(body.quota.maxMonitors, null, "站级不限数量");
});

test("监控任务 CRUD：校验失败返回逐项错误；保存后生成主动搜索任务并给出提醒", async () => {
  const bad = await call<{ errors: { message: string }[] }>("/api/radar/monitors", json("POST", { name: "坏规则", rule: { type: "age", maxHours: 24 } }));
  assert.equal(bad.status, 400);
  assert.match(bad.body.errors[0]!.message, /至少需要一个关键词/);

  const created = await call<{ monitor: MonitorView; warnings: string[]; backfill: { inserted: number } }>("/api/radar/monitors", json("POST", {
    name: "折叠屏",
    rule: { type: "group", op: "and", children: [{ type: "keywords", field: "text", values: ["华为", "荣耀"], quantifier: "any" }, { type: "keywords", field: "title", values: ["折叠"], quantifier: "all" }] },
    search: { providers: ["gnews", "hn"], queries: [], intervalSec: 120 },
    notify: { mode: "instant", channel: "default" },
  }));
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const m = created.body.monitor;
  assert.deepEqual(m.search.queries, ["华为 折叠", "荣耀 折叠"], "没填搜索词时按规则生成");
  assert.equal(m.tasks.length, 4, "2 个搜索词 × 2 个搜索源");
  assert.ok(m.search.intervalSec >= 300, "频率不低于全局下限");
  assert.ok(created.body.warnings.some((w) => /TELEGRAM_BOT_TOKEN/.test(w)), "没配 Bot 时提醒通知不会送达");
  assert.ok(m.tasks.filter((t) => t.provider === "gnews").every((t) => t.intervalSec >= 600), "Google 新闻有自己的最短间隔（10 分钟）");
  assert.ok(m.tasks.filter((t) => t.provider === "hn").every((t) => t.intervalSec === 300), "HN 按全局下限 5 分钟");

  const list = await call<{ monitors: MonitorView[] }>("/api/radar/monitors");
  assert.equal(list.body.monitors.length, 1);
  const off = await call<{ monitor: MonitorView }>(`/api/radar/monitors/${m.id}`, json("PATCH", { enabled: false }));
  assert.equal(off.body.monitor.enabled, false);
  const on = await call<{ monitor: MonitorView }>(`/api/radar/monitors/${m.id}`, json("PATCH", { enabled: true }));
  assert.equal(on.body.monitor.enabled, true);
  const run1 = await call<{ scheduled: number }>(`/api/radar/monitors/${m.id}/run`, { method: "POST" });
  assert.equal(run1.body.scheduled, 4);
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(
    get<{ n: number }>("SELECT COUNT(*) AS n FROM monitor_tasks WHERE last_run_at IS NOT NULL")!.n,
    0,
    "调度器没启动时，保存或「立即运行」只排队、不在请求里直接外呼",
  );
});

test("命中时间线：繁体标题按简体关键词命中并带高亮区间；可标记不相关与全部已读", async () => {
  const id = get<{ id: number }>("SELECT id FROM monitors WHERE name = '折叠屏'")!.id;
  ingestItems("rss-api", [
    { externalId: "h1", url: "https://a.example/h1", title: "華為折疊屏新機曝光", summary: "華為 Mate X7 折疊屏", publishedAt: new Date().toISOString() },
    { externalId: "h2", url: "https://a.example/h2", title: "荣耀折叠旗舰发布", publishedAt: new Date().toISOString() },
    { externalId: "h3", url: "https://a.example/h3", title: "华为手机降价", publishedAt: new Date().toISOString() },
  ]);
  const res = await call<{ hits: HitView[]; nextBefore: number | null }>(`/api/radar/monitors/${id}/hits?state=new`);
  assert.equal(res.status, 200);
  assert.equal(res.body.hits.length, 2);
  const tw = res.body.hits.find((h) => h.item.title.startsWith("華為"))!;
  const [s, e] = tw.item.titleRanges[0]!;
  assert.equal(tw.item.title.slice(s, e), "華為折疊", "两个命中词都落在原文的繁体字上（相邻区间合并）");
  assert.ok(tw.item.snippetRanges.length > 0);
  assert.equal(tw.item.sourceName, "API 测试源");

  const dismiss = await call<{ ok: boolean }>(`/api/radar/hits/${tw.id}`, json("PATCH", { state: "dismissed" }));
  assert.equal(dismiss.status, 200);
  const dismissed = await call<{ hits: HitView[] }>(`/api/radar/monitors/${id}/hits?state=dismissed`);
  assert.equal(dismissed.body.hits.length, 1);
  const readAll = await call<{ changed: number }>(`/api/radar/monitors/${id}/hits/read-all`, { method: "POST" });
  assert.equal(readAll.body.changed, 1);
  const inbox = await call<{ hits: (HitView & { monitorName: string })[] }>("/api/radar/hits?state=all");
  assert.equal(inbox.body.hits[0]!.monitorName, "折叠屏");
  const bad = await call<{ error: string }>(`/api/radar/hits/${tw.id}`, json("PATCH", { state: "suppressed" }));
  assert.equal(bad.status, 400);
});

test("规则预览与库内检索：同一套判定，给出分布、样例与可保存的规则", async () => {
  const preview = await call<PreviewResult>("/api/radar/preview", json("POST", {
    rule: { type: "keywords", field: "title", values: ["折叠"], quantifier: "any" },
    sources: { mode: "all", ids: [] },
    days: 7,
  }));
  assert.equal(preview.status, 200);
  assert.equal(preview.body.matched, 2);
  assert.equal(preview.body.bySource[0]!.sourceName, "API 测试源");
  assert.equal(preview.body.samples.length, 2);
  const invalid = await call<{ errors: unknown[] }>("/api/radar/preview", json("POST", { rule: { type: "nope" } }));
  assert.equal(invalid.status, 400);

  const search = await call<{ total: number; usesIndex: boolean; items: { item: { title: string; titleRanges: [number, number][] } }[]; rule: unknown }>(
    `/api/radar/search?q=${encodeURIComponent("华为折叠屏 -降价")}&days=all`,
  );
  assert.equal(search.status, 200);
  assert.equal(search.body.total, 1);
  assert.equal(search.body.items[0]!.item.title, "華為折疊屏新機曝光");
  assert.equal(search.body.usesIndex, true, "≥3 字的词走全文索引");
  assert.ok(search.body.rule, "返回可直接保存为监控任务的规则");
  const empty = await call<{ error: string }>("/api/radar/search?q=");
  assert.equal(empty.status, 400);
  // 原有资源流的搜索框也能用简体搜到繁体内容（全文索引并集）
  const feed = await call<{ items: { title: string }[] }>(`/api/items?merge=0&search=${encodeURIComponent("华为折叠屏")}`);
  assert.ok(feed.body.items.some((i) => i.title === "華為折疊屏新機曝光"), JSON.stringify(feed.body.items.map((i) => i.title)));
});

test("自定义网页源：试抓预览选择器结果，保存后立即采集并走通用管线", async () => {
  const test1 = await call<{ ok: boolean; items: { title: string; url: string; publishedAt: string | null }[] }>("/api/radar/sources/test", json("POST", {
    kind: "html",
    config: { url: `${base}/list`, itemSelector: "article.row", titleSelector: "h3", timeSelector: ".t", timeAttr: "title", summarySelector: "p" },
  }));
  assert.equal(test1.body.ok, true, JSON.stringify(test1.body));
  assert.equal(test1.body.items.length, 2);
  assert.equal(test1.body.items[0]!.url, `${base}/news/101`);
  assert.ok(test1.body.items[0]!.publishedAt);

  const missing = await call<{ error: string }>("/api/radar/sources", json("POST", { name: "坏网页", kind: "html", config: { url: `${base}/list` } }));
  assert.equal(missing.status, 400);

  const created = await call<{ id: string; summary: { inserted: number; status: string } }>("/api/radar/sources", json("POST", {
    name: "Local News", kind: "html", intervalSec: 900,
    config: { url: `${base}/list`, itemSelector: "article.row", titleSelector: "h3", timeSelector: ".t", timeAttr: "title" },
  }));
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.equal(created.body.id, "web-local-news");
  assert.equal(created.body.summary.inserted, 2);
  const row = get<{ profile: string; kind: string }>("SELECT profile, kind FROM sources WHERE id = 'web-local-news'")!;
  assert.deepEqual({ ...row }, { profile: "generic", kind: "html" });
  // 网页源入库后被「折叠屏」监控实时命中
  const id = get<{ id: number }>("SELECT id FROM monitors WHERE name = '折叠屏'")!.id;
  const hit = get<{ n: number }>("SELECT COUNT(*) AS n FROM monitor_hits h JOIN items i ON i.id = h.item_id WHERE h.monitor_id = ? AND i.source_id = 'web-local-news'", id)!;
  assert.equal(hit.n, 1);

  const patch = await call<{ ok: boolean }>("/api/radar/sources/web-local-news", json("PATCH", { profile: "freebie", intervalSec: 1200 }));
  assert.equal(patch.status, 200);
  assert.equal(get<{ profile: string }>("SELECT profile FROM sources WHERE id = 'web-local-news'")!.profile, "freebie");
  const searchSrc = await call<{ error: string }>("/api/radar/sources/search-gnews", json("PATCH", { profile: "freebie" }));
  assert.equal(searchSrc.status, 400);
});

test("总览：统计监控、命中、队列与索引状态；删除监控任务后 404", async () => {
  const ov = await call<{ monitors: number; unread: number; index: { ready: boolean }; scheduler: { concurrency: number } }>("/api/radar/overview");
  assert.equal(ov.status, 200);
  assert.equal(ov.body.monitors, 1);
  assert.ok(ov.body.index.ready);
  const id = get<{ id: number }>("SELECT id FROM monitors WHERE name = '折叠屏'")!.id;
  assert.equal((await app.request(`/api/radar/monitors/${id}`, { method: "DELETE" })).status, 200);
  assert.equal((await app.request(`/api/radar/monitors/${id}`)).status, 404);
  assert.equal(get<{ n: number }>("SELECT COUNT(*) AS n FROM monitor_tasks WHERE monitor_id = ?", id)!.n, 0, "任务随监控一起删除");
});
