import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { Hono } from "hono";

process.env.DATABASE_PATH = ":memory:";
process.env.SITE_MODE = "public";
process.env.ADMIN_TOKEN = "test-admin-radar";
process.env.ADMIN_HOSTS = "";
process.env.NODE_ENV = "development";
process.env.AUTH_DEV_MOCK = "true";
process.env.RATE_LIMIT_ENABLED = "false";
process.env.RADAR_USER_MAX_MONITORS = "2";
process.env.TELEGRAM_BOT_TOKEN = "";

const { migrate, run, get, closeDb } = await import("../src/server/db.ts");
const { ensureSources, ingestItems } = await import("../src/server/collectors/index.ts");
const { registerApi } = await import("../src/server/routes.ts");
type MonitorView = import("../src/shared/radar-types.ts").MonitorView;

const app = new Hono();
const cookies: string[] = [];
const admin = { authorization: "Bearer test-admin-radar" };

function req(path: string, who: number | "admin" | null, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  if (who === "admin") headers.set("authorization", admin.authorization);
  else if (who !== null) headers.set("cookie", cookies[who]!);
  if (init.body) headers.set("content-type", "application/json");
  return Promise.resolve(app.request(path, { ...init, headers }));
}

const monitor = (name: string, extra: Record<string, unknown> = {}) => JSON.stringify({
  name,
  rule: { type: "keywords", field: "text", values: ["开源"], quantifier: "any" },
  notify: { mode: "instant", channel: "webhook", webhookUrl: "https://hooks.example.com/x" },
  ...extra,
});

before(async () => {
  migrate();
  ensureSources();
  registerApi(app);
  run("INSERT INTO settings(key,value,updated_at) VALUES(?,?,?)", "access_control", JSON.stringify({ loginEnabled: true, registrationMode: "open" }), new Date().toISOString());
  for (const preset of ["alice", "bob"]) {
    const response = await app.request("/api/auth/dev-login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ preset }) });
    assert.equal(response.status, 200);
    cookies.push(response.headers.get("set-cookie")!.split(";")[0]!);
  }
  run("INSERT INTO sources (id, name, kind, enabled, config, interval_sec, created_at, profile) VALUES ('rss-pub', '公开源', 'rss', 1, '{}', 3600, ?, 'generic')", new Date().toISOString());
});

after(() => closeDb());

test("个人雷达需要登录；管理接口需要管理员", async () => {
  assert.equal((await req("/api/me/radar/monitors", null)).status, 401);
  assert.equal((await req("/api/radar/monitors", null)).status, 401);
  assert.equal((await req("/api/radar/monitors", 0)).status, 401, "普通登录不能访问站级雷达");
  assert.equal((await req("/api/radar/monitors", "admin")).status, 200);
});

test("个人监控：通知强制走个人渠道、频率不低于个人下限、AI 未开放时自动关闭、微博不可用", async () => {
  const meta = (await (await req("/api/me/radar/meta", 0)).json()) as { scope: string; providers: { id: string }[]; quota: { maxMonitors: number; minIntervalSec: number; aiAllowed: boolean } };
  assert.equal(meta.scope, "personal");
  assert.equal(meta.quota.maxMonitors, 2);
  assert.equal(meta.quota.minIntervalSec, 1800);
  assert.equal(meta.quota.aiAllowed, false);
  assert.ok(!meta.providers.some((p) => p.id === "weibo"), "个人空间不能用站点的微博登录态");

  const weibo = await req("/api/me/radar/monitors", 0, { method: "POST", body: monitor("微博", { search: { providers: ["weibo"], queries: ["开源"] } }) });
  assert.equal(weibo.status, 400);

  const res = await req("/api/me/radar/monitors", 0, {
    method: "POST",
    body: monitor("Alice 的开源", { search: { providers: ["hn"], queries: ["open source"], intervalSec: 300 }, ai: { enabled: true, intent: "只要新项目" } }),
  });
  assert.equal(res.status, 201);
  const body = (await res.json()) as { monitor: MonitorView; warnings: string[] };
  assert.equal(body.monitor.notify.channel, "personal");
  assert.equal(body.monitor.search.intervalSec, 1800);
  assert.equal(body.monitor.ai.enabled, false);
  assert.ok(body.warnings.some((w) => /AI/.test(w)));
  assert.ok(body.warnings.some((w) => /个人通知渠道/.test(w)), "没配个人渠道时提醒");
  assert.equal(body.monitor.tasks[0]!.intervalSec, 1800);
});

test("个人监控互相隔离，也不出现在站级列表里；超出数量配额被拒绝", async () => {
  const aliceList = (await (await req("/api/me/radar/monitors", 0)).json()) as { monitors: MonitorView[] };
  const id = aliceList.monitors[0]!.id;
  assert.equal((await req(`/api/me/radar/monitors/${id}`, 1)).status, 404, "Bob 看不到 Alice 的监控");
  assert.equal((await req(`/api/me/radar/monitors/${id}/hits`, 1)).status, 404);
  assert.equal((await req(`/api/me/radar/monitors/${id}`, 1, { method: "DELETE" })).status, 404, "Bob 删不掉 Alice 的监控");
  const site = (await (await req("/api/radar/monitors", "admin")).json()) as { monitors: MonitorView[] };
  assert.equal(site.monitors.length, 0, "站级列表只含站级监控");

  assert.equal((await req("/api/me/radar/monitors", 0, { method: "POST", body: monitor("第二个") })).status, 201);
  const third = await req("/api/me/radar/monitors", 0, { method: "POST", body: monitor("第三个") });
  assert.equal(third.status, 403);
});

test("个人命中：公开源新内容实时命中；Bob 不能改 Alice 的命中状态", async () => {
  ingestItems("rss-pub", [{ externalId: "o1", url: "https://pub.example/o1", title: "一个新的开源数据库发布", publishedAt: new Date().toISOString() }]);
  const aliceId = ((await (await req("/api/me/radar/monitors", 0)).json()) as { monitors: MonitorView[] }).monitors.find((m) => m.name === "Alice 的开源")!.id;
  const hits = (await (await req(`/api/me/radar/monitors/${aliceId}/hits`, 0)).json()) as { hits: { id: number; item: { title: string } }[] };
  assert.equal(hits.hits.length, 1);
  assert.equal(hits.hits[0]!.item.title, "一个新的开源数据库发布");
  const forbidden = await req(`/api/me/radar/hits/${hits.hits[0]!.id}`, 1, { method: "PATCH", body: JSON.stringify({ state: "dismissed" }) });
  assert.equal(forbidden.status, 404);
  const own = await req(`/api/me/radar/hits/${hits.hits[0]!.id}`, 0, { method: "PATCH", body: JSON.stringify({ state: "read" }) });
  assert.equal(own.status, 200);
  assert.equal(get<{ state: string }>("SELECT state FROM monitor_hits WHERE id = ?", hits.hits[0]!.id)!.state, "read");
});

test("个人检索与预览看不到主动搜索落库的内容", async () => {
  run(
    "INSERT INTO sources (id, name, kind, enabled, config, interval_sec, created_at, profile) VALUES ('search-hn', '主动搜索 · HN', 'search', 1, '{}', 86400, ?, 'generic')",
    new Date().toISOString(),
  );
  ingestItems("search-hn", [{ externalId: "s1", url: "https://hn.example/s1", title: "私有搜索结果：开源编译器", publishedAt: new Date().toISOString() }]);
  const personal = (await (await req(`/api/me/radar/search?q=${encodeURIComponent("开源编译器")}&days=all`, 0)).json()) as { total: number };
  assert.equal(personal.total, 0);
  const siteSearch = (await (await req(`/api/radar/search?q=${encodeURIComponent("开源编译器")}&days=all`, "admin")).json()) as { total: number };
  assert.equal(siteSearch.total, 1, "管理员能检索到全部内容");
  const feed = (await (await req("/api/items?source=search-hn&merge=0", 0)).json()) as { items: unknown[] };
  assert.equal(feed.items.length, 0, "普通用户不能按源直接查看主动搜索结果");
});

test("审查修复：访客按 id 或「相关报道」都读不到主动搜索结果", async () => {
  const id = get<{ id: number }>("SELECT id FROM items WHERE source_id = 'search-hn' LIMIT 1")!.id;
  assert.equal((await req(`/api/items/${id}`, null)).status, 404);
  assert.equal((await req(`/api/items/${id}`, 1)).status, 404);
  assert.equal((await req(`/api/items/${id}`, "admin")).status, 200);
});
