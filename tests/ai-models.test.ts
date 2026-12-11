import { freshDb } from "./setup.ts";
import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { all, get, getSetting, run, setSetting } from "../src/server/db.ts";
import { config } from "../src/server/config.ts";
import { createApp } from "../src/server/app.ts";
import { encryptSecret } from "../src/server/lib/crypto.ts";
import { setAiFetchForTest } from "../src/server/ai/client.ts";
import { COOL_MS, COOL_SEVERE_MS, healthOf, setAiClockForTest } from "../src/server/ai/health.ts";
import { chatCompletionFor } from "../src/server/ai/router.ts";
import { drainAiQueue, kickAi, pendingAiCount, stopAiWorker } from "../src/server/ai/sentiment.ts";
import { briefQueueIdle, createBrief } from "../src/server/brief/service.ts";
import { beijingDay, createProject, validateProjectInput } from "../src/server/collect/projects.ts";
import { ingestItems } from "../src/server/collect/runner.ts";
import { getSource, sourceAvailability } from "../src/server/collect/sources.ts";
import {
  aiReady,
  aiSettingsView,
  createAiProfile,
  deepseekKeyFromAi,
  getAiSettings,
  updateAiProfile,
  updateAiSettings,
} from "../src/server/settings.ts";
import type { AiProfileMutation, AiSettingsView, AiTestResult, OverviewResponse } from "../src/shared/types.ts";

/* ------------------------------------------------------------------ *
 * 模拟各家接口：按请求里的模型名决定这次怎么回（成功、HTTP 错误码、超时、连不上、截断、乱码）
 * ------------------------------------------------------------------ */

type Step = "ok" | "timeout" | "network" | "truncated" | "garbage" | number;
let plan = new Map<string, Step[]>();
let calls: { model: string; auth: string | null }[] = [];

/** 给某个模型排上几次回应；最后一种一直重复 */
const behave = (model: string, ...steps: Step[]) => plan.set(model, steps);

function fakeFetch(): typeof fetch {
  return (async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { model: string; messages: { content: string }[] };
    const headers = (init?.headers ?? {}) as Record<string, string>;
    calls.push({ model: body.model, auth: headers.authorization ?? null });
    const queue = plan.get(body.model) ?? ["ok"];
    const step = queue.length > 1 ? queue.shift()! : queue[0]!;
    if (step === "timeout") throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    if (step === "network") throw new TypeError("fetch failed");
    if (typeof step === "number") return new Response(`{"error":{"message":"status ${step}"}}`, { status: step });
    let content = '{"ok":true,"headline":"整体平稳","overview":"","events":[],"complaints":[],"suggestions":[]}';
    try {
      const items = JSON.parse(body.messages[1]!.content) as unknown;
      if (Array.isArray(items)) {
        content = JSON.stringify({
          results: items.map((it: { index: number }) => ({ index: it.index, relevant: true, score: 4, category: "游客体验", risk: "none", publisher: "user", summary: "好评", reason: "正面" })),
        });
      }
    } catch {
      /* 不是研判的批量内容 */
    }
    if (step === "garbage") content = "抱歉，我无法完成这个请求";
    return new Response(
      JSON.stringify({ model: `${body.model}-0901`, choices: [{ message: { content }, finish_reason: step === "truncated" ? "length" : "stop" }], usage: { prompt_tokens: 100, completion_tokens: 20 } }),
      { status: 200 },
    );
  }) as typeof fetch;
}

beforeEach(() => {
  freshDb();
  plan = new Map();
  calls = [];
  setAiFetchForTest(fakeFetch());
});

const P = { system: "s", user: "u" };
const parseJson = (c: string) => JSON.parse(c) as unknown;
const add = (input: Record<string, unknown>) => {
  const r = createAiProfile(input);
  return r.profileId!;
};
/** 两套模型：A 主模型（DeepSeek 极速）、B 备用（通义千问） */
function twoProfiles(): { a: string; b: string } {
  const a = add({ name: "DeepSeek 极速", preset: "deepseek", model: "deepseek-flash", apiKey: "sk-deepseek-a" });
  const b = add({ name: "通义千问备用", preset: "custom", baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1", model: "qwen-plus", apiKey: "sk-qwen-b" });
  updateAiSettings({ scenes: { sentiment: [a, b], report: [] } });
  return { a, b };
}
type UsageRow = { purpose: string; model: string; calls: number; failed: number; items: number; prompt_tokens: number; completion_tokens: number };
const usage = () =>
  all<UsageRow>("SELECT purpose, model, SUM(calls) AS calls, SUM(failed) AS failed, SUM(items) AS items, SUM(prompt_tokens) AS prompt_tokens, SUM(completion_tokens) AS completion_tokens FROM ai_usage GROUP BY purpose, model ORDER BY purpose, model");
const pendingMention = (n = 1) => {
  const p = createProject(validateProjectInput({ name: "九寨沟", keywords: ["九寨沟"] }));
  ingestItems({ sourceId: "push", projectId: p.id, query: null, items: Array.from({ length: n }, (_, i) => ({ url: `https://x.example.com/${Date.now()}-${i}`, title: `九寨沟游记 ${i}`, content: "九寨沟的水很美，游客很多。".repeat(10) })) });
  return p;
};

/* ------------------------------------------------------------------ */

test("老版单套配置自动无损迁移为第一套模型；密钥只给打码的，编辑时不填密钥保留原值", () => {
  setSetting("ai", {
    enabled: true,
    preset: "custom",
    baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    model: "qwen-plus",
    apiKeyEnc: encryptSecret("sk-old-1234567890"),
    jsonMode: false,
    extraBody: '{"enable_thinking":false}',
    temperature: 0.3,
    timeoutSec: 45,
    batchSize: 5,
    dailyLimit: 1200,
  });
  const v = aiSettingsView();
  assert.equal(v.profiles.length, 1);
  const p = v.profiles[0]!;
  assert.deepEqual(
    { id: p.id, preset: p.preset, baseUrl: p.baseUrl, model: p.model, jsonMode: p.jsonMode, extraBody: p.extraBody, temperature: p.temperature, timeoutSec: p.timeoutSec, enabled: p.enabled },
    { id: "default", preset: "custom", baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1", model: "qwen-plus", jsonMode: false, extraBody: '{"enable_thinking":false}', temperature: 0.3, timeoutSec: 45, enabled: true },
  );
  assert.equal(p.name, "qwen-plus");
  assert.equal(p.apiKeyMasked, "sk-o****7890");
  assert.ok(!JSON.stringify(v).includes("sk-old-1234567890"), "设置接口里没有明文密钥");
  assert.deepEqual(v.scenes, { sentiment: ["default"], report: [] }, "研判主模型，报告跟随研判");
  assert.deepEqual([v.enabled, v.batchSize, v.dailyLimit, v.ready], [true, 5, 1200, true]);
  assert.ok(aiReady("sentiment") && aiReady("report"));
  assert.equal(getAiSettings().apiKey, "sk-old-1234567890", "旧接口读到的还是这套");
  assert.equal(getSetting("ai_models", null), null, "只是读取，不写库");

  // 第一次保存时才写进 ai_models；不填密钥保留原值
  updateAiProfile("default", { name: "通义千问", apiKey: "" });
  assert.equal(getSetting<{ profiles: { name: string }[] }>("ai_models", { profiles: [] }).profiles[0]?.name, "通义千问");
  assert.equal(getAiSettings().apiKey, "sk-old-1234567890");
  assert.equal(aiSettingsView().profiles[0]!.apiKeyMasked, "sk-o****7890");
  updateAiProfile("default", { apiKey: "sk-new-abcdefghij" });
  assert.equal(getAiSettings().apiKey, "sk-new-abcdefghij");
  // 改全局参数不动模型配置
  updateAiSettings({ dailyLimit: 800 });
  assert.equal(aiSettingsView().dailyLimit, 800);
  assert.equal(aiSettingsView().profiles[0]!.model, "qwen-plus");
  updateAiProfile("default", { clearApiKey: true });
  assert.equal(aiSettingsView().profiles[0]!.hasApiKey, false);
  assert.equal(aiReady("sentiment"), false);
});

test("全新安装用环境变量预填第一套；第一次保存后密钥固定在库里", () => {
  const saved = { aiBaseUrl: config.aiBaseUrl, aiApiKey: config.aiApiKey, aiModel: config.aiModel };
  try {
    Object.assign(config, { aiBaseUrl: "", aiApiKey: "sk-env-abcdef123456", aiModel: "deepseek-v4-pro" });
    const p = aiSettingsView().profiles[0]!;
    assert.deepEqual([p.id, p.preset, p.model, p.hasApiKey, p.deepseek], ["default", "deepseek", "deepseek-v4-pro", true, true]);
    assert.equal(p.name, "DeepSeek（deepseek-v4-pro）");
    assert.ok(aiReady("sentiment"));
    updateAiSettings({ batchSize: 4 });
    config.aiApiKey = "";
    assert.equal(getAiSettings().apiKey, "sk-env-abcdef123456");
    assert.equal(aiSettingsView().batchSize, 4);
  } finally {
    Object.assign(config, saved);
  }
});

test("研判和报告各用各的模型；报告没单独指定时跟随研判", async () => {
  const a = add({ name: "DeepSeek 极速", preset: "deepseek", model: "deepseek-flash", apiKey: "sk-ds" });
  const b = add({ name: "DeepSeek Pro", preset: "deepseek", model: "deepseek-v4-pro", apiKey: "sk-ds" });
  updateAiSettings({ scenes: { sentiment: [a], report: [b] } });
  assert.equal((await chatCompletionFor("sentiment", P, { purpose: "sentiment", parse: parseJson })).profile.id, a);
  assert.equal((await chatCompletionFor("report", P, { purpose: "brief", parse: parseJson })).profile.id, b);
  updateAiSettings({ scenes: { report: [] } });
  assert.equal((await chatCompletionFor("report", P, { purpose: "brief", parse: parseJson })).profile.id, a, "跟随研判");
  assert.deepEqual(calls.map((c) => c.model), ["deepseek-flash", "deepseek-v4-pro", "deepseek-flash"]);

  // 实际业务：研判走 A，简报走 B；结论里记接口返回的模型版本，用量按配置的模型名记
  updateAiSettings({ scenes: { report: [b] } });
  calls = [];
  const pub = new Date(Date.now() - 60_000);
  const p = createProject(validateProjectInput({ name: "九寨沟", keywords: ["九寨沟"] }));
  ingestItems({ sourceId: "push", projectId: p.id, query: null, items: [{ url: "https://x.example.com/1", title: "九寨沟游记", content: "九寨沟的水很美，游客很多。".repeat(10), publishedAt: pub.toISOString() }] });
  assert.equal(await drainAiQueue(), 1);
  assert.equal(get<{ m: string }>("SELECT ai_model AS m FROM mentions")?.m, "deepseek-flash-0901");
  createBrief({ scope: "all", projectId: null, period: "daily", endDay: beijingDay(pub), trigger: "manual" }, new Date(pub.getTime() + 1000));
  await briefQueueIdle();
  assert.deepEqual(calls.map((c) => c.model), ["deepseek-flash", "deepseek-v4-pro"]);
  assert.deepEqual(
    usage().filter((u) => u.purpose !== "test").map((u) => [u.purpose, u.model, u.calls, u.failed]),
    [
      ["brief", "deepseek-flash", 1, 0],
      ["brief", "deepseek-v4-pro", 2, 0],
      ["sentiment", "deepseek-flash", 2, 0],
    ],
  );
});

test("主模型 429 / 500 / 402 / 超时 / 截断 / 返回乱码时自动换备用，用量按实际模型记", async () => {
  for (const failure of [429, 500, 402, "timeout", "network", "truncated", "garbage"] as Step[]) {
    freshDb();
    setAiFetchForTest(fakeFetch());
    plan = new Map();
    calls = [];
    const { a, b } = twoProfiles();
    behave("deepseek-flash", failure);
    pendingMention(2);
    assert.equal(await drainAiQueue(), 2, `${failure}`);
    const m = all<{ ai_status: string; ai_model: string }>("SELECT ai_status, ai_model FROM mentions");
    assert.deepEqual(m.map((x) => [x.ai_status, x.ai_model]), [["done", "qwen-plus-0901"], ["done", "qwen-plus-0901"]], `${failure}：由备用完成`);
    assert.deepEqual(calls.map((c) => [c.model, c.auth]), [["deepseek-flash", "Bearer sk-deepseek-a"], ["qwen-plus", "Bearer sk-qwen-b"]]);
    const tokens = failure === "truncated" || failure === "garbage" ? 100 : 0;
    assert.deepEqual(
      usage().map((u) => [u.model, u.calls, u.failed, u.items, u.prompt_tokens]),
      [
        ["deepseek-flash", 1, 1, 0, tokens],
        ["qwen-plus", 1, 0, 2, 100],
      ],
      `${failure}：失败的记在主模型名下（有回复的照记 Token），成功的记在备用名下并计条数`,
    );
    assert.equal(healthOf(a).failures, 1);
    assert.equal(healthOf(b).lastOkAt !== null, true);
    // 402（余额不足）第一次就冷却
    assert.equal(healthOf(a).coolingUntil !== null, failure === 402, `${failure}`);
  }
});

test("连续失败进入冷却，期间直接走备用；冷却到期后再试主模型，成功就恢复", async () => {
  let now = Date.parse("2026-12-11T10:00:00+08:00");
  setAiClockForTest(() => now);
  const { a, b } = twoProfiles();
  behave("deepseek-flash", 500);
  const go = async () => {
    calls = [];
    const r = await chatCompletionFor("sentiment", P, { purpose: "sentiment", parse: parseJson });
    return [r.profile.id, calls.map((c) => c.model)];
  };
  assert.deepEqual(await go(), [b, ["deepseek-flash", "qwen-plus"]]);
  assert.equal(healthOf(a).coolingUntil, null, "失败 1 次还不冷却");
  assert.deepEqual(await go(), [b, ["deepseek-flash", "qwen-plus"]]);
  assert.equal(healthOf(a).coolingUntil, new Date(now + COOL_MS).toISOString(), "连续失败 2 次冷却 5 分钟");
  assert.deepEqual(await go(), [b, ["qwen-plus"]], "冷却中直接跳过");
  // 冷却到期：再试一次主模型，还是失败就接着冷却
  now += COOL_MS + 1000;
  assert.deepEqual(await go(), [b, ["deepseek-flash", "qwen-plus"]]);
  assert.ok(healthOf(a).coolingUntil);
  // 主模型好了：到期后试成功，恢复正常
  behave("deepseek-flash", "ok");
  now += COOL_MS + 1000;
  assert.deepEqual(await go(), [a, ["deepseek-flash"]]);
  assert.deepEqual([healthOf(a).failures, healthOf(a).coolingUntil], [0, null]);

  // 密钥无效（401）：第一次就冷却 10 分钟
  behave("deepseek-flash", 401);
  assert.deepEqual(await go(), [b, ["deepseek-flash", "qwen-plus"]]);
  assert.equal(healthOf(a).coolingUntil, new Date(now + COOL_SEVERE_MS).toISOString());

  // 都在冷却：只试冷却最早到期的那个（A 10 分钟后到期，B 现在开始冷却 5 分钟 → 先到期的是 B）
  behave("qwen-plus", 503);
  await assert.rejects(go(), /HTTP 503/);
  await assert.rejects(go(), /HTTP 503/);
  assert.ok(healthOf(b).coolingUntil && healthOf(a).coolingUntil);
  calls = [];
  await assert.rejects(chatCompletionFor("sentiment", P, { purpose: "sentiment", parse: parseJson }));
  assert.deepEqual(calls.map((c) => c.model), ["qwen-plus"], "全在冷却时只试最早到期的");
});

test("主备都失败：错误里列出每个模型的原因；研判本轮不再一批批等超时", async () => {
  twoProfiles();
  behave("deepseek-flash", "timeout");
  behave("qwen-plus", 429);
  await assert.rejects(chatCompletionFor("sentiment", P, { purpose: "sentiment", parse: parseJson }), /2 套模型都失败了：「DeepSeek 极速」AI 接口超时.*「通义千问备用」AI 接口请求过于频繁/);
  freshDb();
  setAiFetchForTest(fakeFetch());
  twoProfiles();
  behave("deepseek-flash", 500);
  behave("qwen-plus", 500);
  updateAiSettings({ batchSize: 2 });
  pendingMention(6);
  calls = [];
  assert.equal(await drainAiQueue(), 0, "返回 0：不再连续触发");
  assert.equal(calls.length, 2, "只试了第一批（主、备各一次），后面两批留到下一轮");
  const st = all<{ ai_status: string; ai_attempts: number; ai_error: string | null }>("SELECT ai_status, ai_attempts, ai_error FROM mentions ORDER BY id");
  assert.equal(st.filter((x) => x.ai_attempts === 1).length, 2);
  assert.ok(st.every((x) => x.ai_status === "pending"));
  assert.match(st.find((x) => x.ai_attempts === 1)!.ai_error ?? "", /都失败了/);
});

/** 请求晚一点回来（第一个请求特别慢），记下同时有几个在途、第一个回来时一共发出了几个 */
function slowFetch(): { stats: { peak: number; started: number; startedWhenFirstDone: number } } {
  const stats = { peak: 0, started: 0, startedWhenFirstDone: 0 };
  let active = 0;
  const base = fakeFetch();
  setAiFetchForTest((async (url: string | URL | Request, init?: RequestInit) => {
    const n = ++stats.started;
    active += 1;
    stats.peak = Math.max(stats.peak, active);
    try {
      await new Promise((r) => setTimeout(r, n === 1 ? 200 : 5));
      return await base(url, init);
    } finally {
      active -= 1;
      if (n === 1) stats.startedWhenFirstDone = stats.started;
    }
  }) as typeof fetch);
  return { stats };
}

test("并发数：默认 1；最多同时发 N 批，哪批回来了就接着发下一批；一批主备都失败后不再发新的批次", async () => {
  assert.equal(aiSettingsView().concurrency, 1, "默认一批回来再发下一批");
  setSetting("ai", { concurrency: 50 });
  assert.equal(aiSettingsView().concurrency, 10, "库里存的超出范围也按 10 算");
  assert.equal(updateAiSettings({ concurrency: 0 }).concurrency, 1);
  assert.equal(updateAiSettings({ concurrency: 99 }).concurrency, 10, "最多 10");
  assert.equal(getSetting<{ concurrency?: number }>("ai", {}).concurrency, 10, "存的也是 10");
  assert.equal(updateAiSettings({ concurrency: "abc" }).concurrency, 10, "不是数字：保持原值");
  assert.equal(updateAiSettings({ concurrency: "2.6" }).concurrency, 3);
  assert.equal(updateAiSettings({ batchSize: 4, dailyLimit: 900 }).concurrency, 3, "只改别的参数不动并发数");

  // 并发 3、每批 2 条，11 条分 6 批：同时最多 3 个请求；第一批很慢，另外两路照样把后面的批次发完，不等它
  const { stats } = slowFetch();
  twoProfiles();
  updateAiSettings({ batchSize: 2, concurrency: 3 });
  pendingMention(11);
  calls = [];
  assert.equal(await drainAiQueue(), 11);
  assert.equal(stats.peak, 3, "同时最多 3 个请求");
  assert.equal(calls.length, 6, "每批一次请求");
  assert.equal(stats.startedWhenFirstDone, 6, "第一批还没回来，后面 5 批已经由另外两路发完");
  assert.equal(all("SELECT id FROM mentions WHERE ai_status = 'done' AND ai_model = 'deepseek-flash-0901'").length, 11);
  assert.deepEqual(usage().map((u) => [u.model, u.calls, u.failed, u.items]), [["deepseek-flash", 6, 0, 11]]);

  // 并发 1：和以前一样，一批回来再发下一批
  freshDb();
  const one = slowFetch().stats;
  twoProfiles();
  updateAiSettings({ batchSize: 2 });
  pendingMention(5);
  assert.equal(await drainAiQueue(), 5);
  assert.deepEqual([one.peak, one.started, one.startedWhenFirstDone], [1, 3, 1]);

  // 主备都失败：已经发出的 2 批照常收回，剩下 3 批不再发，留到下一轮
  freshDb();
  slowFetch();
  twoProfiles();
  behave("deepseek-flash", 500);
  behave("qwen-plus", 500);
  updateAiSettings({ batchSize: 2, concurrency: 2 });
  pendingMention(10);
  calls = [];
  assert.equal(await drainAiQueue(), 0, "返回 0：不再连续触发");
  assert.equal(calls.length, 4, "两路各一批，主备各试一次");
  const st = all<{ ai_status: string; ai_attempts: number }>("SELECT ai_status, ai_attempts FROM mentions");
  assert.deepEqual([st.filter((x) => x.ai_attempts === 1).length, st.filter((x) => x.ai_attempts === 0).length], [4, 6]);
  assert.ok(st.every((x) => x.ai_status === "pending"));
});

test("每轮取整数波（一波 = 每批条数 × 并发数），至少三波、至少 64 条", async () => {
  const setup = (batchSize: number, concurrency: number, pending: number) => {
    freshDb();
    slowFetch();
    twoProfiles();
    updateAiSettings({ batchSize, concurrency });
    pendingMention(pending);
  };
  setup(10, 5, 160);
  assert.equal(await drainAiQueue(), 150, "每批 10 条 × 5 路 × 3 波");
  assert.equal(await drainAiQueue(), 10);
  setup(5, 4, 100);
  assert.equal(await drainAiQueue(), 80, "一波 20 条，凑满 64 条要 4 波：最后一波也是满的");
  assert.equal(await drainAiQueue(), 20);
  setup(8, 1, 70);
  assert.equal(await drainAiQueue(), 64, "并发 1、每批 8 条：和以前一样每轮 64 条");
});

test("一轮处理了内容就马上接着下一轮，不再等 2 秒", async () => {
  twoProfiles();
  updateAiSettings({ batchSize: 8, concurrency: 1 });
  pendingMention(130);
  stopAiWorker();
  const t0 = Date.now();
  kickAi(0);
  while (pendingAiCount() > 0 && Date.now() - t0 < 8000) await new Promise((r) => setTimeout(r, 10));
  assert.equal(pendingAiCount(), 0);
  assert.ok(Date.now() - t0 < 1500, `130 条分 3 轮（64 + 64 + 2），轮与轮之间不等：用了 ${Date.now() - t0} 毫秒`);
});

test("deepseekKeyFromAi：主模型不是 DeepSeek、备用是 DeepSeek 时照样复用；场景里的优先，停用的跳过", () => {
  assert.equal(deepseekKeyFromAi(), "", "默认那套没填密钥");
  const listed = add({ name: "DeepSeek（列表里的）", preset: "deepseek", apiKey: "sk-ds-listed" });
  const q = add({ name: "通义千问", preset: "custom", baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1", model: "qwen-plus", apiKey: "sk-qwen" });
  const d = add({ name: "DeepSeek 备用", preset: "deepseek", model: "deepseek-flash", apiKey: "sk-ds-backup" });
  updateAiSettings({ scenes: { sentiment: [q, d], report: [] } });
  assert.equal(deepseekKeyFromAi(), "sk-ds-backup", "研判链里的 DeepSeek 优先");
  assert.equal(sourceAvailability(getSource("deepseek")!).available, true, "DeepSeek 联网搜索可用");
  assert.equal(aiSettingsView().hasDeepseekKey, true);
  updateAiProfile(d, { enabled: false });
  assert.equal(deepseekKeyFromAi(), "sk-ds-listed", "停用的跳过，退到列表里第一个可用的");
  updateAiProfile(listed, { baseUrl: "https://api.deepseek.com.evil.example/v1", model: "deepseek-flash" });
  assert.equal(deepseekKeyFromAi(), "", "只认 DeepSeek 官方域名");
});

test("接口：新增、修改（密钥留空不改）、复制、删除（从场景移除）、单独测试连接、场景校验、总览降级提示", async () => {
  const app = createApp({ serveWeb: false });
  const req = (method: string, path: string, body?: unknown) =>
    app.request(path, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });

  let r = await req("POST", "/api/settings/ai/profiles", { name: "DeepSeek 极速", preset: "deepseek", apiKey: "sk-deepseek-1234567890" });
  assert.equal(r.status, 200);
  const created = (await r.json()) as AiProfileMutation;
  const a = created.profileId!;
  assert.equal(created.ai.profiles.find((p) => p.id === a)?.apiKeyMasked, "sk-d****7890");
  assert.equal((await req("POST", "/api/settings/ai/profiles", { name: "x", preset: "custom", baseUrl: "ftp://x", model: "m" })).status, 400);
  assert.equal((await req("POST", "/api/settings/ai/profiles", { name: "x", preset: "custom", model: "m" })).status, 400, "自定义要填地址");

  r = await req("PUT", `/api/settings/ai/profiles/${a}`, { name: "DeepSeek 主力", apiKey: "", timeoutSec: 60 });
  const updated = ((await r.json()) as AiProfileMutation).ai.profiles.find((p) => p.id === a)!;
  assert.deepEqual([updated.name, updated.timeoutSec, updated.hasApiKey, updated.apiKeyMasked], ["DeepSeek 主力", 60, true, "sk-d****7890"]);

  r = await req("POST", `/api/settings/ai/profiles/${a}/duplicate`);
  const dup = (await r.json()) as AiProfileMutation;
  const copy = dup.ai.profiles.find((p) => p.id === dup.profileId)!;
  assert.deepEqual([copy.name, copy.hasApiKey], ["DeepSeek 主力 副本", true]);
  r = await req("PUT", `/api/settings/ai/profiles/${copy.id}`, { model: "deepseek-v4-pro" });
  assert.equal(r.status, 200);

  assert.equal((await req("PUT", "/api/settings/ai", { scenes: { sentiment: [a, "nope"] } })).status, 400);
  r = await req("PUT", "/api/settings/ai", { enabled: true, batchSize: 6, concurrency: 4, scenes: { sentiment: [a, copy.id], report: [copy.id] } });
  const view = (await r.json()) as AiSettingsView;
  assert.deepEqual(view.scenes, { sentiment: [a, copy.id], report: [copy.id] });
  assert.deepEqual([view.batchSize, view.concurrency], [6, 4]);
  const all = (await (await req("GET", "/api/settings")).json()) as { ai: AiSettingsView };
  assert.ok(!JSON.stringify(all).includes("sk-deepseek-1234567890"), "设置里没有明文密钥");

  // 单独测试某一套；用表单里还没保存的参数测（密钥沿用已保存的）
  r = await req("POST", "/api/settings/ai/test", { profileId: copy.id });
  const t1 = (await r.json()) as AiTestResult;
  assert.deepEqual([t1.ok, t1.model, t1.profileName], [true, "deepseek-v4-pro-0901", "DeepSeek 主力 副本"]);
  r = await req("POST", "/api/settings/ai/test", { profileId: a, profile: { model: "deepseek-chat-test", apiKey: "" } });
  assert.equal(((await r.json()) as AiTestResult).ok, true);
  assert.deepEqual(calls.at(-1), { model: "deepseek-chat-test", auth: "Bearer sk-deepseek-1234567890" });
  behave("qwen-test", 401);
  r = await req("POST", "/api/settings/ai/test", { profile: { preset: "custom", baseUrl: "https://example.com/v1", model: "qwen-test", apiKey: "sk-x" } });
  assert.equal(r.status, 400);
  assert.match(((await r.json()) as { error: string }).error, /密钥无效/);
  // 新增中、还没保存的配置不填密钥：不会借用已保存配置的密钥发到表单里的地址
  r = await req("POST", "/api/settings/ai/test", { profile: { preset: "custom", baseUrl: "https://unknown.example.com/v1", model: "probe-model", apiKey: "" } });
  assert.equal(r.status, 200);
  assert.deepEqual(calls.at(-1), { model: "probe-model", auth: null });
  assert.equal(usage().filter((u) => u.purpose === "test").reduce((n, u) => n + u.calls, 0), 4, "测试连接也记用量");

  // 总览：研判主模型；主模型冷却时提示由备用接替
  behave("deepseek-flash", 500);
  await chatCompletionFor("sentiment", P, { purpose: "sentiment", parse: parseJson });
  await chatCompletionFor("sentiment", P, { purpose: "sentiment", parse: parseJson });
  const ov = (await (await req("GET", "/api/overview")).json()) as OverviewResponse;
  assert.equal(ov.health.aiModel, "DeepSeek 主力");
  assert.match(ov.health.aiDegraded ?? "", /主模型「DeepSeek 主力」冷却中，由备用「DeepSeek 主力 副本」接替/);
  const sys = (await (await req("GET", "/api/system")).json()) as { aiHealth: { id: string; coolingUntil: string | null }[] };
  assert.ok(sys.aiHealth.find((h) => h.id === a)?.coolingUntil);

  // 删除被场景引用的模型：一并从场景里移除
  r = await req("DELETE", `/api/settings/ai/profiles/${copy.id}`);
  const del = (await r.json()) as AiProfileMutation;
  assert.deepEqual(del.removedFrom, ["sentiment", "report"]);
  assert.deepEqual(del.ai.scenes, { sentiment: [a], report: [] });
  assert.equal((await req("DELETE", `/api/settings/ai/profiles/${copy.id}`)).status, 404);
  run("DELETE FROM settings WHERE key = 'ai_models'");
  assert.equal(aiSettingsView().profiles[0]?.id, "default", "ai_models 被删掉时退回旧版配置");
});
