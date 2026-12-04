import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { Hono } from "hono";

process.env.DATABASE_PATH = ":memory:";
process.env.SITE_MODE = "selfhost";
process.env.ADMIN_TOKEN = "";
process.env.TELEGRAM_BOT_TOKEN = "";

const { migrate, run, get, all, closeDb } = await import("../src/server/db.ts");
const { ensureSources, ingestItems } = await import("../src/server/collectors/index.ts");
const { registerApi } = await import("../src/server/routes.ts");
const { createMonitor, updateMonitor } = await import("../src/server/radar/monitors.ts");
const { runTask } = await import("../src/server/radar/scheduler.ts");
const { syncSearchIndex } = await import("../src/server/radar/fts.ts");
const { runCleanup, DEFAULT_RETENTION } = await import("../src/server/retention.ts");
type RadarProvider = import("../src/server/radar/providers.ts").RadarProvider;
type RawItem = import("../src/server/collectors/types.ts").RawItem;

const app = new Hono();
const SITE = { owner: null, personal: false } as const;
const nowIso = () => new Date().toISOString();
let userA = 0;
let userB = 0;

function addGenericSource(id: string, name = id): void {
  run(
    "INSERT INTO sources (id, name, kind, enabled, config, interval_sec, created_at, profile) VALUES (?, ?, 'rss', 1, ?, 3600, ?, 'generic')",
    id, name, JSON.stringify({ feeds: [{ id, url: `https://${id}.example/feed` }] }), nowIso(),
  );
}

function raw(id: string, title: string, extra: Partial<RawItem> = {}): RawItem {
  return { externalId: id, url: `https://news.example/${id}`, title, summary: extra.summary ?? "", publishedAt: nowIso(), ...extra };
}

function hitsOf(monitorId: number) {
  return all<{ id: number; item_id: number; via: string; state: string; notify_status: string; dup_of: number | null; terms: string; title: string; source_id: string }>(
    "SELECT h.id, h.item_id, h.via, h.state, h.notify_status, h.dup_of, h.terms, i.title, i.source_id FROM monitor_hits h JOIN items i ON i.id = h.item_id WHERE h.monitor_id = ? ORDER BY h.id",
    monitorId,
  );
}

function monitorInput(over: Record<string, unknown> = {}) {
  return {
    name: "华为动态",
    rule: { type: "group", op: "and", children: [{ type: "keywords", field: "text", values: ["华为"], quantifier: "any" }, { type: "keywords", field: "text", values: ["招聘"], quantifier: "any", not: true }] },
    sources: { mode: "all", ids: [] },
    notify: { mode: "instant", channel: "webhook", webhookUrl: "https://hooks.example.com/radar" },
    ...over,
  };
}

before(() => {
  migrate();
  ensureSources();
  registerApi(app);
  addGenericSource("rss-tech", "科技快讯");
  addGenericSource("rss-other", "其它资讯");
  userA = Number(run("INSERT INTO users (linuxdo_id, username, rss_token, created_at, last_login_at) VALUES (1, 'a', 'tok-a', ?, ?)", nowIso(), nowIso()).lastInsertRowid);
  userB = Number(run("INSERT INTO users (linuxdo_id, username, rss_token, created_at, last_login_at) VALUES (2, 'b', 'tok-b', ?, ?)", nowIso(), nowIso()).lastInsertRowid);
});

after(() => closeDb());

test("通用管线：不跑白嫖口径（提问式标题不判噪音、不降级），按主题分类、进全文索引", () => {
  ingestItems("rss-tech", [
    raw("g1", "如何评价华为最新发布的鸿蒙系统？", { summary: "社区讨论" }),
    raw("g2", "某云厂商 GPU 年付 99 元", { summary: "价格公告" }),
  ]);
  const rows = all<{ title: string; kind: string; ai_keep: number | null; obtain: string | null; category: string }>(
    "SELECT title, kind, ai_keep, obtain, category FROM items WHERE source_id = 'rss-tech' ORDER BY id",
  );
  assert.equal(rows.length, 2);
  assert.equal(rows[0]!.kind, "info", "提问式标题在通用管线里不是噪音");
  assert.equal(rows[0]!.ai_keep, null);
  assert.equal(rows[0]!.obtain, null, "通用管线不判获取方式");
  assert.equal(rows[1]!.kind, "info", "带价格也不降级成 deal");
  syncSearchIndex();
  const indexed = get<{ n: number }>("SELECT COUNT(*) AS n FROM items_fts WHERE items_fts MATCH ?", '"鸿蒙系统"')!.n;
  assert.equal(indexed, 1);
});

test("原有管线不受影响：资源雷达源仍按白嫖口径分类", () => {
  ingestItems("v2ex-free", [raw("f1", "【福利】免费送 3 个 ChatGPT 兑换码", { url: "https://v2ex.com/t/f1" })]);
  const row = get<{ kind: string; obtain: string }>("SELECT kind, obtain FROM items WHERE source_id = 'v2ex-free'")!;
  assert.equal(row.kind, "freebie");
});

test("新建监控任务：校验配置并静默回填历史命中（不通知）", () => {
  const bad = createMonitor({ ...monitorInput(), name: "" }, SITE);
  assert.equal(bad.ok, false);
  const res = createMonitor(monitorInput(), SITE, { backfillDays: 7 });
  assert.ok(res.ok, JSON.stringify(!res.ok && res.errors));
  if (!res.ok) return;
  assert.equal(res.backfill?.inserted, 1, "回填到那条鸿蒙讨论");
  const hits = hitsOf(res.monitor.id);
  assert.equal(hits[0]!.via, "backfill");
  assert.equal(hits[0]!.state, "read");
  assert.equal(hits[0]!.notify_status, "none", "回填不通知");
});

test("实时匹配：新入库条目命中即写记录、排队通知；排除词生效；同一事件多源报道折叠", () => {
  const monitorId = get<{ id: number }>("SELECT id FROM monitors WHERE name = '华为动态'")!.id;
  ingestItems("rss-tech", [
    raw("s1", "华为发布 Mate 80 系列"),
    raw("s2", "华为招聘 2027 届校园", { summary: "招聘启事" }),
    raw("s3", "小米汽车宣布降价"),
  ]);
  ingestItems("rss-other", [raw("s4", "华为发布 Mate 80 系列", { url: "https://other.example/s4" })]);
  const hits = hitsOf(monitorId).filter((h) => h.via === "stream");
  assert.deepEqual(hits.map((h) => h.title), ["华为发布 Mate 80 系列", "华为发布 Mate 80 系列"]);
  assert.equal(hits[0]!.notify_status, "pending");
  assert.deepEqual(JSON.parse(hits[0]!.terms), ["华为"]);
  assert.equal(hits[1]!.dup_of, hits[0]!.id, "第二个来源的同题报道折叠到第一条");
  assert.equal(hits[1]!.notify_status, "skipped");
});

test("来源范围：include 只看指定源，修改规则后自动回填", () => {
  const res = createMonitor(monitorInput({ name: "只看其它资讯", sources: { mode: "include", ids: ["rss-other"] }, notify: { mode: "off" } }), SITE, { backfillDays: 7 });
  assert.ok(res.ok);
  if (!res.ok) return;
  assert.deepEqual(hitsOf(res.monitor.id).map((h) => h.source_id), ["rss-other"]);
  const upd = updateMonitor(res.monitor.id, { ...monitorInput({ name: "只看其它资讯", notify: { mode: "off" } }), sources: { mode: "all", ids: [] } }, SITE);
  assert.ok(upd.ok);
  if (!upd.ok) return;
  assert.ok((upd.backfill?.inserted ?? 0) >= 1, "范围放宽后回填出科技快讯里的命中");
  assert.equal(upd.monitor.ruleVersion, 2);
});

function mockProvider(items: RawItem[] | Error, id = "hn"): RadarProvider {
  return {
    info: { id, label: "测试搜索", description: "", group: "community", available: true, reason: null, minIntervalSec: 300, personalAllowed: true },
    hostKey: "test",
    hostGapMs: 0,
    async search() {
      if (items instanceof Error) throw items;
      return items;
    },
  };
}

test("主动搜索：结果入 search-* 源，只匹配发起者名下的任务；发起任务不受来源范围限制；不进公开时间线", async () => {
  // 别人（用户 B）也有一个匹配「量子」的任务，不应看到 A 的搜索结果
  const resB = createMonitor(monitorInput({ name: "B 的量子", rule: { type: "keywords", field: "text", values: ["量子"], quantifier: "any" }, notify: { mode: "off" } }), { owner: userB, personal: false }, { backfillDays: 0 });
  assert.ok(resB.ok);
  // 一条已经被公开源收录的报道（不在 A 的来源范围内）
  ingestItems("rss-other", [raw("q0", "量子计算新突破：100 比特芯片", { url: "https://pub.example/q0" })]);
  const resA = createMonitor(
    monitorInput({
      name: "A 的量子",
      rule: { type: "keywords", field: "title", values: ["量子"], quantifier: "any" },
      sources: { mode: "include", ids: ["rss-tech"] },
      search: { queries: ["量子计算"], providers: ["hn"], intervalSec: 600 },
      notify: { mode: "off" },
    }),
    { owner: userA, personal: false },
    { backfillDays: 0 },
  );
  assert.ok(resA.ok, JSON.stringify(!resA.ok && resA.errors));
  if (!resA.ok || !resB.ok) return;
  const task = get<{ id: number; interval_sec: number }>("SELECT id, interval_sec FROM monitor_tasks WHERE monitor_id = ?", resA.monitor.id)!;
  assert.equal(task.interval_sec, 600);
  const result = await runTask(task.id, {
    provider: mockProvider([
      { externalId: "x1", url: "https://hn.example/x1", title: "量子纠错进展", publishedAt: nowIso() },
      { externalId: "x2", url: "https://hn.example/x2", title: "与主题无关的帖子", publishedAt: nowIso() },
      { externalId: "x3", url: "https://pub.example/q0", title: "量子计算新突破：100 比特芯片", publishedAt: nowIso() },
    ]),
  });
  assert.equal(result.ok, true, result.error ?? "");
  assert.equal(result.fetched, 3);
  assert.equal(result.inserted, 2, "已被公开源收录的 URL 不重复入库");
  const titles = hitsOf(resA.monitor.id).map((h) => h.title).sort();
  assert.deepEqual(titles, ["量子纠错进展", "量子计算新突破：100 比特芯片"], "发起任务命中自己搜到的结果，包括范围外的已有条目");
  assert.ok(hitsOf(resA.monitor.id).every((h) => h.via === "search"));
  // B 在公开源入库时已经实时命中那条公开报道；A 搜到的新内容（只在 search-* 源里）B 看不到
  assert.deepEqual(hitsOf(resB.monitor.id).map((h) => h.title), ["量子计算新突破：100 比特芯片"]);
  assert.ok(!hitsOf(resB.monitor.id).some((h) => h.title === "量子纠错进展"), "B 看不到 A 搜到的新内容");
  // 自动创建的 search-* 源名称要立刻可见，而不是露出内部 id
  const { listHits } = await import("../src/server/radar/service.ts");
  const page = listHits(userA, { monitorId: resA.monitor.id, filter: "all", limit: 10 });
  assert.ok(page.hits.some((h) => h.item.sourceName === "主动搜索 · 测试搜索"), JSON.stringify(page.hits.map((h) => h.item.sourceName)));
  const task2 = get<{ last_status: string; last_hits: number; fail_streak: number }>("SELECT last_status, last_hits, fail_streak FROM monitor_tasks WHERE id = ?", task.id)!;
  assert.equal(task2.last_status, "ok");
  assert.equal(task2.last_hits, 2);
  // 公开时间线默认不含主动搜索结果
  const feed = (await (await app.request("/api/items?merge=0&limit=200")).json()) as { items: { source_id?: string; sourceId?: string; title: string }[] };
  assert.ok(!feed.items.some((i) => i.title === "量子纠错进展"), "主动搜索结果不进公开资源流");
});

test("主动搜索结果被公开源再次收录时「转正」，其他人的监控任务随之命中", () => {
  const bId = get<{ id: number }>("SELECT id FROM monitors WHERE name = 'B 的量子'")!.id;
  ingestItems("rss-tech", [raw("p1", "量子纠错进展", { url: "https://hn.example/x1" })]);
  const row = get<{ source_id: string }>("SELECT source_id FROM items WHERE url_key = 'hn.example/x1'")!;
  assert.equal(row.source_id, "rss-tech");
  assert.deepEqual(hitsOf(bId).map((h) => h.title), ["量子计算新突破：100 比特芯片", "量子纠错进展"], "转正后 B 也命中");
});

test("主动搜索失败：记录错误并指数退避", async () => {
  const id = get<{ id: number }>("SELECT t.id FROM monitor_tasks t JOIN monitors m ON m.id = t.monitor_id WHERE m.name = 'A 的量子'")!.id;
  const before = Date.now();
  const r = await runTask(id, { provider: mockProvider(new Error("HTTP 429")) });
  assert.equal(r.ok, false);
  const t = get<{ last_status: string; last_error: string; fail_streak: number; next_run_at: string; interval_sec: number }>("SELECT * FROM monitor_tasks WHERE id = ?", id)!;
  assert.equal(t.last_status, "failed");
  assert.match(t.last_error, /429/);
  assert.equal(t.fail_streak, 1);
  assert.ok(Date.parse(t.next_run_at) - before >= t.interval_sec * 1000 * 2 * 0.89, "第一次失败等待约两倍间隔");
});

test("保留策略：被监控命中的旧条目在命中保留期内不会被清理", () => {
  const old = new Date(Date.now() - 200 * 86_400_000).toISOString();
  run("UPDATE items SET published_at = ?, first_seen_at = ? WHERE title = '小米汽车宣布降价'", old, old);
  run("UPDATE items SET published_at = ?, first_seen_at = ? WHERE title LIKE '如何评价华为%'", old, old);
  const report = runCleanup({ ...DEFAULT_RETENTION, itemDays: 30, keptDays: 30 });
  assert.ok((report.deleted["过期非福利条目"] ?? 0) >= 1);
  assert.equal(get<{ n: number }>("SELECT COUNT(*) AS n FROM items WHERE title = '小米汽车宣布降价'")!.n, 0, "无人命中的旧条目被清理");
  assert.equal(get<{ n: number }>("SELECT COUNT(*) AS n FROM items WHERE title LIKE '如何评价华为%'")!.n, 1, "有命中的旧条目保留");
});

test("搜索源不能当普通源删除或手动采集", async () => {
  const del = await app.request("/api/sources/search-hn", { method: "DELETE" });
  assert.equal(del.status, 400);
  const collect = await app.request("/api/sources/search-hn/collect", { method: "POST" });
  const body = (await collect.json()) as { ok: boolean; error?: string };
  assert.equal(body.ok, false);
  assert.match(body.error ?? "", /监控任务/);
});

test("主动搜索基线：任务首次成功只记录不推送；之后新增的才通知，中途失败不会重置基线", async () => {
  const res = createMonitor(
    monitorInput({
      name: "基线测试",
      rule: { type: "keywords", field: "title", values: ["基线词"], quantifier: "any" },
      search: { queries: ["基线词"], providers: ["hn"], intervalSec: 600 },
      notify: { mode: "instant", channel: "webhook", webhookUrl: "https://hooks.example.com/radar" },
    }),
    SITE,
    { backfillDays: 0 },
  );
  assert.ok(res.ok);
  if (!res.ok) return;
  const taskId = get<{ id: number }>("SELECT id FROM monitor_tasks WHERE monitor_id = ?", res.monitor.id)!.id;
  const item = (n: number): RawItem => ({ externalId: `b${n}`, url: `https://hn.example/base-${n}`, title: `基线词 第 ${n} 条`, publishedAt: nowIso() });
  await runTask(taskId, { provider: mockProvider([item(1), item(2)]) });
  assert.deepEqual(hitsOf(res.monitor.id).map((h) => [h.state, h.notify_status]), [["new", "none"], ["new", "none"]], "首批结果可见但不推送");
  await runTask(taskId, { provider: mockProvider(new Error("网络错误")) });
  await runTask(taskId, { provider: mockProvider([item(1), item(2), item(3)]) });
  const hs = hitsOf(res.monitor.id);
  assert.equal(hs.length, 3);
  assert.equal(hs[2]!.notify_status, "pending", "基线之后的新增内容进入通知队列");
});

test("审查修复：危险正则（连续 ? 量词）被拒绝；屏蔽词同样拒绝", async () => {
  const { validateRule } = await import("../src/shared/radar-rule.ts");
  const { safeRegex } = await import("../src/server/enrich/blocklist.ts");
  const evil = ".?".repeat(30) + "z";
  assert.equal(validateRule({ type: "regex", field: "title", pattern: evil }).ok, false);
  assert.equal(safeRegex(evil), false);
  assert.equal(validateRule({ type: "regex", field: "title", pattern: "apple\\s?watch" }).ok, true, "单个 ? 仍然允许");
});

test("审查修复：资源分类管线的源也会把主动搜索结果转正，且公开接口看不到未转正的搜索结果", async () => {
  ingestItems("search-hn", [raw("leak1", "私有搜索：开源 Steam 游戏限免", { url: "https://store.example/app/42" })]);
  const id = get<{ id: number }>("SELECT id FROM items WHERE url_key = 'store.example/app/42'")!.id;
  // 非管理员（公开站访客）不能按 id 读到；这里在 selfhost 下管理员可读，单独校验 SQL 过滤靠 public 测试覆盖
  ingestItems("v2ex-free", [raw("pub1", "【福利】Steam 游戏限免 免费领取", { url: "https://store.example/app/42" })]);
  assert.equal(get<{ source_id: string }>("SELECT source_id FROM items WHERE id = ?", id)!.source_id, "v2ex-free", "freebie 源入库时转正");
});

test("审查修复：攒批通知失败后，处于退避中的命中不会被提前重发", async () => {
  const { setRadarSender, drainNotifications } = await import("../src/server/radar/notify.ts");
  const res = createMonitor(monitorInput({ name: "退避测试", rule: { type: "keywords", field: "title", values: ["退避词"], quantifier: "any" }, notify: { mode: "batch", batchMinutes: 5, channel: "webhook", webhookUrl: "https://hooks.example.com/x" } }), SITE, { backfillDays: 0 });
  assert.ok(res.ok);
  if (!res.ok) return;
  ingestItems("rss-tech", Array.from({ length: 20 }, (_, i) => raw(`bo${i}`, `退避词 新闻 ${i} 号 ${"甲乙丙丁戊己庚辛壬癸".slice(i % 10, i % 10 + 1)}${i}`)));
  let sends = 0;
  setRadarSender(async () => { sends += 1; throw new Error("down"); });
  const t0 = Date.now() + 6 * 60_000;
  for (let k = 0; k < 4; k += 1) await drainNotifications(new Date(t0 + k * 15_000));
  setRadarSender(null);
  const maxAttempts = get<{ n: number }>("SELECT MAX(notify_attempts) AS n FROM monitor_hits WHERE monitor_id = ?", res.monitor.id)!.n;
  assert.ok(maxAttempts <= 1, `一分钟内不应重试多次，实际最多 ${maxAttempts} 次`);
  assert.equal(get<{ n: number }>("SELECT COUNT(*) AS n FROM monitor_hits WHERE monitor_id = ? AND notify_status = 'failed'", res.monitor.id)!.n, 0);
});
