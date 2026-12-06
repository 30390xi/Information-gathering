import { freshDb } from "./setup.ts";
import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { all } from "../src/server/db.ts";
import { createApp } from "../src/server/app.ts";
import { config } from "../src/server/config.ts";
import { AiCallError, chatCompletion } from "../src/server/ai/client.ts";
import { aiUsageStats, isPeak, parseUsage, recordAiUsage } from "../src/server/ai/usage.ts";
import { drainAiQueue, setAiCallerForTest } from "../src/server/ai/sentiment.ts";
import { setBriefAiForTest } from "../src/server/brief/compose.ts";
import { briefQueueIdle, createBrief } from "../src/server/brief/service.ts";
import { beijingDay, createProject, validateProjectInput } from "../src/server/collect/projects.ts";
import { ingestItems } from "../src/server/collect/runner.ts";
import { setSearchRunnerForTest } from "../src/server/collect/search/index.ts";
import { fetchDeepseek, searchDeepseek } from "../src/server/collect/search/deepseek.ts";
import { getAiSettings, updateAiPricing, updateAiSettings } from "../src/server/settings.ts";

beforeEach(() => {
  freshDb();
  config.adminPassword = "";
  setSearchRunnerForTest(async () => []);
  setAiCallerForTest(null);
  setBriefAiForTest(null);
});

afterEach(() => {
  setAiCallerForTest(null);
  setBriefAiForTest(null);
});

/** 北京时间某个时刻 */
const bj = (s: string) => new Date(`${s}+08:00`);
type Row = { day: string; peak: number; purpose: string; model: string; calls: number; failed: number; items: number; prompt_tokens: number; cache_hit_tokens: number; completion_tokens: number; billable: number };
const rows = () => all<Row>("SELECT * FROM ai_usage ORDER BY purpose, peak");

test("解析 usage：DeepSeek 的缓存命中、OpenAI 的 cached_tokens；高峰时段按工作日 9–12、14–18 点", () => {
  assert.deepEqual(parseUsage({ prompt_tokens: 1200, completion_tokens: 300, prompt_cache_hit_tokens: 800, prompt_cache_miss_tokens: 400 }), { prompt: 1200, completion: 300, cacheHit: 800 });
  assert.deepEqual(parseUsage({ prompt_tokens: 100, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 64 } }), { prompt: 100, completion: 5, cacheHit: 64 });
  assert.deepEqual(parseUsage({ prompt_tokens: 10, completion_tokens: 2, prompt_cache_hit_tokens: 99 }), { prompt: 10, completion: 2, cacheHit: 10 }, "命中数不超过输入数");
  assert.equal(parseUsage(null), null);
  assert.equal(parseUsage({ prompt_tokens: 0 }), null);
  // 2026-12-07 是周一
  assert.equal(isPeak(bj("2026-12-07T09:00:00")), true);
  assert.equal(isPeak(bj("2026-12-07T11:59:00")), true);
  assert.equal(isPeak(bj("2026-12-07T12:30:00")), false, "午间是空闲时段");
  assert.equal(isPeak(bj("2026-12-07T14:00:00")), true);
  assert.equal(isPeak(bj("2026-12-07T18:00:00")), false);
  assert.equal(isPeak(bj("2026-12-07T08:59:00")), false);
  assert.equal(isPeak(bj("2026-12-05T10:00:00")), false, "周六全天空闲");
});

test("chatCompletion 返回用量；输出被截断时错误里带着已经消耗的 Token", async () => {
  const s = { ...getAiSettings(), apiKey: "sk-test" };
  const reply = (finish: string) =>
    (async () =>
      new Response(
        JSON.stringify({ model: "deepseek-flash", choices: [{ message: { content: '{"ok":true}' }, finish_reason: finish }], usage: { prompt_tokens: 50, completion_tokens: 7, prompt_cache_hit_tokens: 32 } }),
        { status: 200 },
      )) as unknown as typeof fetch;
  const r = await chatCompletion(s, { system: "s", user: "u" }, { fetchImpl: reply("stop") });
  assert.deepEqual(r.usage, { prompt: 50, completion: 7, cacheHit: 32 });
  await assert.rejects(
    chatCompletion(s, { system: "s", user: "u" }, { fetchImpl: reply("length") }),
    (err: unknown) => err instanceof AiCallError && err.usage?.completion === 7 && /截断/.test(err.message),
  );
});

test("研判按批记用量：成功的 Token 与条数、失败的次数（截断的也计 Token）", async () => {
  const p = createProject(validateProjectInput({ name: "九寨沟", keywords: ["九寨沟"] }));
  ingestItems({
    sourceId: "push",
    projectId: p.id,
    query: null,
    items: [1, 2, 3].map((i) => ({ url: `https://x.example.com/${i}`, title: `九寨沟游记 ${i}`, content: "九寨沟的水很美，游客很多。".repeat(10) })),
  });
  updateAiSettings({ apiKey: "sk-test", model: "deepseek-flash" });
  setAiCallerForTest(async ({ user }) => {
    const items = JSON.parse(user) as { index: number }[];
    return {
      model: "DeepSeek-V4.1-Flash-1017",
      usage: { prompt: 3000, completion: 600, cacheHit: 1000 },
      content: JSON.stringify({ results: items.map((it) => ({ index: it.index, relevant: true, score: 4, category: "游客体验", risk: "none", publisher: "user", summary: "游记", reason: "正面" })) }),
    };
  });
  assert.equal(await drainAiQueue(), 3);
  let r = rows();
  assert.equal(r.length, 1);
  assert.deepEqual(
    { purpose: r[0]!.purpose, model: r[0]!.model, calls: r[0]!.calls, failed: r[0]!.failed, items: r[0]!.items, p: r[0]!.prompt_tokens, c: r[0]!.completion_tokens, hit: r[0]!.cache_hit_tokens },
    { purpose: "sentiment", model: "deepseek-flash", calls: 1, failed: 0, items: 3, p: 3000, c: 600, hit: 1000 },
    "按设置里的模型名记，而不是接口返回的版本名",
  );

  // 再来一条，模型输出被截断：算一次失败调用，Token 照记
  ingestItems({ sourceId: "push", projectId: p.id, query: null, items: [{ url: "https://x.example.com/9", title: "九寨沟初雪", content: "九寨沟迎来初雪。".repeat(10) }] });
  setAiCallerForTest(async () => {
    throw new AiCallError("AI 输出被截断", { prompt: 900, completion: 500, cacheHit: 0 });
  });
  await drainAiQueue();
  r = rows();
  const total = r.reduce((t, x) => ({ calls: t.calls + x.calls, failed: t.failed + x.failed, p: t.p + x.prompt_tokens, c: t.c + x.completion_tokens }), { calls: 0, failed: 0, p: 0, c: 0 });
  assert.deepEqual(total, { calls: 2, failed: 1, p: 3900, c: 1100 });
});

test("费用估算：缓存命中 / 未命中 / 输出分别计价，高峰 2 倍；没有单价的模型单独列出；按次计费的联网搜索", () => {
  const now = bj("2026-12-07T20:00:00");
  // deepseek-flash 空闲时段：命中 20 万、未命中 80 万、输出 10 万 → 0.2×0.02 + 0.8×1 + 0.1×4 = 1.204 元
  recordAiUsage({ purpose: "sentiment", model: "deepseek-flash", usage: { prompt: 1_000_000, cacheHit: 200_000, completion: 100_000 }, items: 500, ok: true, at: bj("2026-12-07T13:00:00") });
  // 同样的量在高峰时段 → 2.408 元
  recordAiUsage({ purpose: "sentiment", model: "deepseek-flash", usage: { prompt: 1_000_000, cacheHit: 200_000, completion: 100_000 }, items: 500, ok: true, at: bj("2026-12-07T10:00:00") });
  // 简报用 v4-pro（空闲）：未命中 10 万、输出 1 万 → 0.1×4.5 + 0.01×13.5 = 0.585 元
  recordAiUsage({ purpose: "brief", model: "deepseek-v4-pro", usage: { prompt: 100_000, cacheHit: 0, completion: 10_000 }, ok: true, at: bj("2026-12-06T09:00:00") });
  // 没有单价的自定义模型
  recordAiUsage({ purpose: "test", model: "qwen-plus", usage: { prompt: 1000, cacheHit: 0, completion: 10 }, ok: true, at: bj("2026-12-07T15:00:00") });
  // 联网搜索 4 次，3 次有结果（计费）→ 3 × 5 / 1000 = 0.015 元；1 次失败
  for (const billable of [true, true, true, false]) recordAiUsage({ purpose: "search", model: "deepseek", ok: true, billable, at: bj("2026-12-07T16:00:00") });
  recordAiUsage({ purpose: "search", model: "deepseek", ok: false, at: bj("2026-12-07T16:00:00") });
  // 统计期外的不算
  recordAiUsage({ purpose: "sentiment", model: "deepseek-flash", usage: { prompt: 9_000_000, cacheHit: 0, completion: 0 }, ok: true, at: bj("2026-11-01T10:00:00") });

  let st = aiUsageStats(7, now);
  assert.equal(st.daily.length, 7);
  assert.equal(st.to, "2026-12-07");
  assert.equal(st.from, "2026-12-01");
  const near = (a: number, b: number, why = "") => assert.ok(Math.abs(a - b) < 1e-6, `${a} ≠ ${b} ${why}`);
  near(st.total.cost, 1.204 + 2.408 + 0.585 + 0.015);
  near(st.today.cost, 1.204 + 2.408 + 0.015);
  near(st.monthly, Math.round(((1.204 + 2.408 + 0.585 + 0.015) / 7) * 30 * 100) / 100);
  assert.equal(st.total.items, 1000);
  assert.equal(st.total.calls, 4 + 5);
  assert.equal(st.total.failed, 1);
  assert.equal(st.total.billable, 3);
  assert.equal(st.total.peakTokens, 1_100_000 + 1010, "周一 10:00 的研判和 15:00 的测试连接都在高峰时段");
  assert.deepEqual(st.missingPrice, ["qwen-plus"]);
  assert.deepEqual(st.byPurpose.map((x) => x.purpose), ["sentiment", "brief", "test", "search"]);
  assert.deepEqual(st.byModel.map((x) => [x.model, x.price ? "有单价" : "无单价"]), [["deepseek-flash", "有单价"], ["deepseek-v4-pro", "有单价"], ["qwen-plus", "无单价"]]);
  near(st.byModel[0]!.cost, 1.204 + 2.408);
  near(st.daily.find((d) => d.day === "2026-12-06")!.cost, 0.585);

  // 补上单价后算进去；改了 Flash 的单价，历史费用按新单价重算；传 null 恢复内置单价
  updateAiPricing({ models: { "Qwen-Plus": { cacheMiss: 2, output: 8 }, "deepseek-flash": { cacheHit: 0.04, cacheMiss: 2, output: 8, peakMultiplier: 1 } }, search: 10 });
  st = aiUsageStats(7, now);
  assert.deepEqual(st.missingPrice, []);
  near(st.byModel.find((x) => x.model === "qwen-plus")!.cost, (1000 * 2 + 10 * 8) / 1e6);
  near(st.byModel[0]!.cost, 2.408 * 2, "单价翻倍、取消高峰倍数：1.204×2 + 1.204×2");
  near(st.byPurpose.find((x) => x.purpose === "search")!.cost, 0.03);
  assert.deepEqual(st.pricing.custom.sort(), ["deepseek-flash", "qwen-plus"]);
  updateAiPricing({ models: { "deepseek-flash": null } });
  near(aiUsageStats(7, now).byModel[0]!.cost, 1.204 + 2.408);
  assert.throws(() => updateAiPricing({ models: { x: { cacheMiss: -1, output: 1 } } }), /非负数字/);
  assert.throws(() => updateAiPricing({ fetch: "abc" }), /元 \/ 千次/);
  assert.throws(() => updateAiPricing({ search: null }), /元 \/ 千次/, "空值不能当成 0");
  assert.throws(() => updateAiPricing({ models: { x: { cacheMiss: "", output: 1 } } }), /非负数字/, "没填输入单价");
  assert.throws(() => updateAiPricing({ models: { x: { cacheMiss: 1, output: 1, peakMultiplier: 20 } } }), /1–10/);
  assert.deepEqual(updateAiPricing({ models: { y: { cacheMiss: "0.8", output: "2", cacheHit: "" } } }).models.y, { cacheHit: 0.8, cacheMiss: 0.8, output: 2, peakMultiplier: 1 }, "缓存命中不填按未命中算");
});

test("联网搜索、正文兜底按次记：有结果才计费，失败记为失败调用", async () => {
  const ok = (body: unknown) => (async () => new Response(JSON.stringify(body), { status: 200 })) as unknown as typeof fetch;
  await searchDeepseek("sk", {}, { query: "九寨沟", limit: 5, log: () => undefined }, ok({ results: [{ title: "九寨沟", url: "https://a.example.com/1" }] }));
  await searchDeepseek("sk", {}, { query: "九寨沟", limit: 5, log: () => undefined }, ok({ results: [] }));
  await assert.rejects(searchDeepseek("sk", {}, { query: "x", limit: 5, log: () => undefined }, (async () => new Response("no", { status: 402 })) as unknown as typeof fetch));
  await fetchDeepseek("sk", "https://a.example.com/1", ok({ title: "t", content: "正文" }));
  await fetchDeepseek("sk", "https://a.example.com/2", ok({ title: "t", content: "" }));
  const by = Object.fromEntries(
    ["search", "fetch"].map((p) => [p, rows().filter((r) => r.purpose === p).reduce((t, r) => ({ calls: t.calls + r.calls, failed: t.failed + r.failed, billable: t.billable + r.billable }), { calls: 0, failed: 0, billable: 0 })]),
  );
  assert.deepEqual(by, { search: { calls: 3, failed: 1, billable: 1 }, fetch: { calls: 2, failed: 0, billable: 1 } });
});

test("简报撰写也记用量；接口：统计与改单价", async () => {
  const p = createProject(validateProjectInput({ name: "九寨沟", keywords: ["九寨沟"] }));
  const pub = new Date(Date.now() - 1000);
  ingestItems({ sourceId: "push", projectId: p.id, query: null, items: [{ url: "https://x.example.com/1", title: "九寨沟排队太久", publishedAt: pub.toISOString() }] });
  setBriefAiForTest(async () => ({ model: "m", usage: { prompt: 2000, completion: 400, cacheHit: 0 }, content: JSON.stringify({ headline: "平稳", events: [], complaints: [], suggestions: [] }) }));
  createBrief({ scope: "all", projectId: null, period: "daily", endDay: beijingDay(pub), trigger: "manual" }, new Date(pub.getTime() + 1000));
  await briefQueueIdle();
  const brief = rows().find((r) => r.purpose === "brief");
  assert.deepEqual([brief?.calls, brief?.prompt_tokens, brief?.completion_tokens], [1, 2000, 400]);

  const app = createApp({ serveWeb: false });
  const res = await app.request("/api/ai/usage?days=30");
  const st = (await res.json()) as { days: number; total: { prompt: number }; daily: unknown[]; pricing: { models: Record<string, unknown> } };
  assert.equal(st.days, 30);
  assert.equal(st.daily.length, 30);
  assert.equal(st.total.prompt, 2000);
  assert.ok(st.pricing.models["deepseek-flash"]);
  const bad = await app.request("/api/settings/ai-pricing", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ models: { m: { cacheMiss: "x", output: 1 } } }) });
  assert.equal(bad.status, 400);
  const good = await app.request("/api/settings/ai-pricing", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ models: { m: { cacheMiss: 1, output: 2, cacheHit: 0.1, peakMultiplier: 1 } } }) });
  assert.deepEqual(((await good.json()) as { models: Record<string, unknown> }).models.m, { cacheHit: 0.1, cacheMiss: 1, output: 2, peakMultiplier: 1 });
});
