import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";

process.env.DATABASE_PATH = ":memory:";
process.env.SITE_MODE = "selfhost";
process.env.ADMIN_TOKEN = "";
process.env.PUBLIC_BASE_URL = "https://radar.example";

const { migrate, run, get, all, closeDb } = await import("../src/server/db.ts");
const { ensureSources, ingestItems } = await import("../src/server/collectors/index.ts");
const { createMonitor } = await import("../src/server/radar/monitors.ts");
const { drainAiQueue, setRadarAiCaller, buildRelevancePrompt, parseVerdicts } = await import("../src/server/radar/ai.ts");
const { drainNotifications, setRadarSender, formatMessages } = await import("../src/server/radar/notify.ts");
const { getMonitor } = await import("../src/server/radar/store.ts");

const SITE = { owner: null, personal: false } as const;
let seq = 0;
const sent: { monitor: string; text: string; hits: number }[] = [];

function source(): string {
  return "rss-ai-test";
}

function ingest(titles: string[], url = (i: number) => `https://ai.example/${++seq}-${i}`): void {
  ingestItems(source(), titles.map((title, i) => ({ externalId: `x${++seq}`, url: url(i), title, publishedAt: new Date().toISOString() })));
}

function make(name: string, keyword: string, extra: Record<string, unknown> = {}): number {
  const res = createMonitor({
    name,
    rule: { type: "keywords", field: "text", values: [keyword], quantifier: "any" },
    notify: { mode: "instant", channel: "webhook", webhookUrl: "https://hooks.example.com/x", timezone: "UTC" },
    ...extra,
  }, SITE, { backfillDays: 0 });
  assert.ok(res.ok, JSON.stringify(!res.ok && res.errors));
  return res.ok ? res.monitor.id : 0;
}

function hits(monitorId: number) {
  return all<{ id: number; title: string; state: string; ai_status: string; ai_score: number | null; ai_reason: string | null; ai_attempts: number; ai_next_at: string | null; notify_status: string; notify_after: string | null; notify_attempts: number; notify_error: string | null; notified_at: string | null }>(
    "SELECT h.*, i.title FROM monitor_hits h JOIN items i ON i.id = h.item_id WHERE monitor_id = ? ORDER BY h.id",
    monitorId,
  );
}

function hhmm(d: Date): string {
  return d.toISOString().slice(11, 16);
}

before(() => {
  migrate();
  ensureSources();
  run("INSERT INTO sources (id, name, kind, enabled, config, interval_sec, created_at, profile) VALUES (?, 'AI 测试源', 'rss', 1, '{}', 3600, ?, 'generic')", source(), new Date().toISOString());
  setRadarSender(async (m, text, payload) => {
    if (text.includes("FAIL")) throw new Error("webhook 返回 500");
    sent.push({ monitor: m.name, text, hits: payload.hits.length });
  });
});
beforeEach(() => {
  sent.length = 0;
  setRadarAiCaller(null);
});
after(() => {
  setRadarSender(null);
  setRadarAiCaller(null);
  closeDb();
});

test("AI 判定：相关的放行并排队通知，不相关和低于阈值的折叠且不通知", async () => {
  const id = make("芯片新闻", "芯片", { ai: { enabled: true, intent: "只要国产芯片的产品发布与量产消息，不要股价评论", minScore: 60 } });
  ingest(["国产芯片量产突破 3nm", "芯片股午后拉升", "芯片设计大赛报名"]);
  assert.ok(hits(id).every((h) => h.ai_status === "pending" && h.notify_status === "waiting"), "开 AI 时先等判定再通知");
  const prompts: string[] = [];
  setRadarAiCaller(async ({ system, user }) => {
    prompts.push(system);
    const items = JSON.parse(user) as { index: number; title: string }[];
    return JSON.stringify(items.map((it) => ({
      index: it.index,
      relevant: !it.title.includes("股"),
      score: it.title.includes("量产") ? 92 : it.title.includes("大赛") ? 45 : 20,
      reason: it.title.includes("量产") ? "量产消息" : "无关",
    })));
  });
  assert.equal(await drainAiQueue(), 3);
  const [a, b, c] = hits(id);
  assert.deepEqual([a!.ai_status, a!.ai_score, a!.state, a!.notify_status], ["relevant", 92, "new", "pending"]);
  assert.deepEqual([b!.ai_status, b!.state, b!.notify_status], ["irrelevant", "suppressed", "skipped"]);
  assert.deepEqual([c!.ai_status, c!.state, c!.notify_status], ["irrelevant", "suppressed", "skipped"], "relevant 但分数低于阈值也折叠");
  assert.match(prompts[0]!, /只要国产芯片的产品发布与量产消息/);
});

test("AI 判定：用户点过「不相关」的标题作为反例进入提示词", async () => {
  const id = get<{ id: number }>("SELECT id FROM monitors WHERE name = '芯片新闻'")!.id;
  const first = hits(id)[0]!;
  run("UPDATE monitor_hits SET state = 'dismissed' WHERE id = ?", first.id);
  const prompt = buildRelevancePrompt(getMonitor(id)!, [first.title]);
  assert.match(prompt, /不相关」的例子/);
  assert.match(prompt, /国产芯片量产突破/);
});

test("AI 判定失败：按 1/5/15 分钟重试三次，仍失败时按策略照常通知", async () => {
  const id = make("失败重试", "重试关键词", { ai: { enabled: true, intent: "测试", onFailure: "keep" } });
  ingest(["重试关键词 第一条"]);
  setRadarAiCaller(async () => {
    throw new Error("模型超时");
  });
  await drainAiQueue();
  let h = hits(id)[0]!;
  assert.equal(h.ai_attempts, 1);
  assert.ok(Date.parse(h.ai_next_at!) > Date.now() + 50_000, "约 1 分钟后重试");
  for (let i = 0; i < 3; i += 1) {
    run("UPDATE monitor_hits SET ai_next_at = ? WHERE id = ?", new Date(Date.now() - 1000).toISOString(), h.id);
    await drainAiQueue();
  }
  h = hits(id)[0]!;
  assert.equal(h.ai_status, "failed");
  assert.match(h.ai_reason ?? "", /模型超时/);
  assert.equal(h.notify_status, "pending", "keep 策略：AI 挂了也照常通知");
});

test("AI 未配置：直接按失败策略收尾（drop = 不通知但保留在时间线）；超出每日额度同样处理", async () => {
  const id = make("未配置 AI", "无模型", { ai: { enabled: true, intent: "测试", onFailure: "drop" } });
  ingest(["无模型 内容"]);
  await drainAiQueue();
  const h = hits(id)[0]!;
  assert.equal(h.ai_status, "failed");
  assert.match(h.ai_reason ?? "", /未配置 AI/);
  assert.equal(h.notify_status, "skipped");
  assert.equal(h.state, "new", "drop 只是不通知，仍可在时间线看到");

  const budget = make("额度", "额度词", { ai: { enabled: true, intent: "测试", maxPerDay: 1 } });
  ingest(["额度词 一", "额度词 二"]);
  setRadarAiCaller(async ({ user }) => JSON.stringify((JSON.parse(user) as { index: number }[]).map((x) => ({ index: x.index, relevant: true, score: 80, reason: "ok" }))));
  await drainAiQueue();
  const bh = hits(budget);
  assert.deepEqual(bh.map((x) => x.ai_status), ["relevant", "skipped"]);
  assert.match(bh[1]!.ai_reason ?? "", /额度/);
});

test("AI 返回解析：只认合法索引与字段，全部无效时报错", () => {
  const v = parseVerdicts('好的：[{"index":0,"relevant":true,"score":"88","reason":"x"},{"index":9,"relevant":true,"score":1},{"index":1,"relevant":"yes","score":5}]', [0, 1]);
  assert.equal(v.size, 1);
  assert.equal(v.get(0)!.score, 88);
  assert.throws(() => parseVerdicts("[]", [0]), /无效/);
  assert.throws(() => parseVerdicts("没有 JSON", [0]), /JSON/);
});

test("即时通知：一条消息列出命中、来源、命中词与 AI 理由，发送后统一标记", async () => {
  const id = make("即时通知", "即时词");
  ingest(["即时词 甲", "即时词 乙"]);
  await drainNotifications();
  const mine = sent.filter((x) => x.monitor === "即时通知");
  assert.equal(mine.length, 1, "两条命中合成一条消息");
  assert.equal(mine[0]!.hits, 2);
  assert.match(mine[0]!.text, /📡 即时通知 · 2 条新命中/);
  assert.match(mine[0]!.text, /即时词 甲/);
  assert.match(mine[0]!.text, /命中：即时词/);
  assert.match(mine[0]!.text, /https:\/\/radar\.example\/#radar\?monitor=/);
  const hs = hits(id);
  assert.ok(hs.every((h) => h.notify_status === "sent"));
  assert.equal(new Set(hs.map((h) => h.notified_at)).size, 1, "同一条消息里的命中共用发送时间");
  assert.equal(await drainNotifications(), 0, "不会重复发送");
});

test("攒批通知：窗口内不发，到点把该任务所有待发命中合成一条", async () => {
  const id = make("攒批", "攒批词", { notify: { mode: "batch", batchMinutes: 30, channel: "webhook", webhookUrl: "https://hooks.example.com/x", timezone: "UTC" } });
  ingest(["攒批词 1"]);
  ingest(["攒批词 2"]);
  assert.equal(await drainNotifications(new Date()), 0);
  assert.equal(await drainNotifications(new Date(Date.now() + 31 * 60_000)), 2);
  assert.equal(sent.filter((s) => s.monitor === "攒批").length, 1);
  assert.ok(hits(id).every((h) => h.notify_status === "sent"));
});

test("免打扰：时段内到期的通知顺延到时段结束", async () => {
  const now = new Date();
  const quiet = `${hhmm(new Date(now.getTime() - 3_600_000))}-${hhmm(new Date(now.getTime() + 3_600_000))}`;
  const id = make("免打扰", "夜间词", { notify: { mode: "instant", channel: "webhook", webhookUrl: "https://hooks.example.com/x", timezone: "UTC", quietHours: quiet } });
  ingest(["夜间词 新闻"]);
  const drainAt = new Date(Date.now() + 1000);
  await drainNotifications(drainAt);
  assert.equal(sent.filter((x) => x.monitor === "免打扰").length, 0, "免打扰时段内不发");
  const h = hits(id)[0]!;
  assert.equal(h.notify_status, "pending");
  const delay = Date.parse(h.notify_after!) - drainAt.getTime();
  assert.ok(delay > 55 * 60_000 && delay <= 61 * 60_000, `顺延约 1 小时，实际 ${Math.round(delay / 60_000)} 分钟`);
});

test("频率上限：每小时消息数用完后顺延 10 分钟", async () => {
  const id = make("限频", "限频词", { notify: { mode: "instant", channel: "webhook", webhookUrl: "https://hooks.example.com/x", timezone: "UTC", maxPerHour: 1 } });
  ingest(["限频词 一"]);
  await drainNotifications();
  ingest(["限频词 二"]);
  assert.equal(await drainNotifications(), 0);
  const second = hits(id)[1]!;
  assert.equal(second.notify_status, "pending");
  assert.ok(Date.parse(second.notify_after!) > Date.now() + 9 * 60_000);
});

test("发送失败：按 1/5/15/60 分钟重试，第 5 次仍失败标记 failed", async () => {
  const id = make("发送失败", "FAIL");
  ingest(["FAIL 内容"]);
  await drainNotifications();
  let h = hits(id)[0]!;
  assert.equal(h.notify_attempts, 1);
  assert.match(h.notify_error ?? "", /500/);
  assert.ok(Date.parse(h.notify_after!) > Date.now() + 50_000);
  run("UPDATE monitor_hits SET notify_attempts = 4, notify_after = ? WHERE id = ?", new Date(Date.now() - 1000).toISOString(), h.id);
  await drainNotifications();
  h = hits(id)[0]!;
  assert.equal(h.notify_status, "failed");
});

test("同一事件多源报道在一条消息里只列一次", () => {
  const m = getMonitor(get<{ id: number }>("SELECT id FROM monitors WHERE name = '即时通知'")!.id)!;
  const doc = (id: number, url: string) => ({ id, sourceId: "s", title: "同一事件", summary: "", content: "", author: "", url, category: null, kind: null, tags: [], score: 0, publishedAt: null, seenAt: null, titleKey: "same-key" });
  const texts = formatMessages(m, [{ hit: { id: 1, item_id: 1, terms: "[]", ai_score: 77, ai_reason: "理由", notify_attempts: 0 }, doc: doc(1, "https://a/1") }]);
  assert.equal(texts.length, 1);
  assert.match(texts[0]!, /AI 77 分：理由/);
  const many = Array.from({ length: 40 }, (_, i) => ({ hit: { id: i, item_id: i, terms: "[]", ai_score: null, ai_reason: null, notify_attempts: 0 }, doc: { ...doc(i, `https://a/${i}`), title: "很长的标题".repeat(30) } }));
  const split = formatMessages(m, many);
  assert.ok(split.length > 1, "超过 Telegram 长度上限时拆成多条");
  assert.ok(split.every((t) => t.length <= 4096));
});
