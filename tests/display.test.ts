import { freshDb } from "./setup.ts";
import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { run } from "../src/server/db.ts";
import { config } from "../src/server/config.ts";
import { createApp } from "../src/server/app.ts";
import { beijingDay, createProject, validateProjectInput } from "../src/server/collect/projects.ts";
import { ingestItems } from "../src/server/collect/runner.ts";
import { displayBoard, parseProjectIds } from "../src/server/display.ts";
import { signToken, verifySignedToken } from "../src/server/lib/crypto.ts";
import { shiftDay } from "../src/server/brief/period.ts";
import type { DisplayResponse } from "../src/shared/types.ts";

const app = createApp({ serveWeb: false });

beforeEach(() => {
  freshDb();
  config.adminPassword = "";
});

afterEach(() => {
  config.adminPassword = "";
});

const today = beijingDay(new Date());
/** 北京时间某天某点（YYYY-MM-DD、HH:mm） */
const at = (day: string, hm: string) => new Date(`${day}T${hm}:00+08:00`).toISOString();
/** 固定「现在」为今天 15:00，不受跑测试的时刻影响 */
const NOW = new Date(at(today, "15:00"));

function seed() {
  const jzg = createProject(validateProjectInput({ name: "九寨沟", keywords: ["九寨沟"] }));
  const hl = createProject(validateProjectInput({ name: "黄龙", keywords: ["黄龙"] }));
  const em = createProject(validateProjectInput({ name: "峨眉山", keywords: ["峨眉山"], enabled: false }));
  ingestItems({
    sourceId: "push",
    projectId: null,
    query: null,
    items: [
      { url: "https://a.com/1", title: "九寨沟游客排队三小时_四川在线", publishedAt: at(today, "10:00") },
      { url: "https://b.com/2", title: "九寨沟游客排队三小时 - 网易", publishedAt: at(today, "11:00") },
      { url: "https://a.com/3", title: "九寨沟秋色正浓", publishedAt: at(today, "12:00") },
      { url: "https://a.com/4", title: "九寨沟门票调整", publishedAt: at(shiftDay(today, -1), "12:00") },
      { url: "https://a.com/5", title: "九寨沟旧闻差评", publishedAt: at(shiftDay(today, -10), "12:00") },
      { url: "https://a.com/6", title: "黄龙景区停车难", publishedAt: at(today, "09:00") },
      { url: "https://a.com/7", title: "黄龙门票预约", publishedAt: at(shiftDay(today, -3), "12:00") },
      { url: "https://a.com/8", title: "峨眉山猴子抢食", publishedAt: at(today, "09:30") },
      { url: "https://a.com/9", title: "九寨沟周边广告", publishedAt: at(today, "13:00") },
    ],
  });
  // 研判结果：[链接, 相关, 情感分, 风险]
  const verdicts: [string, number, number, string | null][] = [
    ["https://a.com/1", 1, 1, "high"],
    ["https://b.com/2", 1, 2, null],
    ["https://a.com/3", 1, 5, null],
    ["https://a.com/4", 1, 3, null],
    ["https://a.com/5", 1, 1, "high"],
    ["https://a.com/6", 1, 2, "medium"],
    ["https://a.com/9", 0, 3, "high"], // 不相关的不算声量，也不算高风险
  ];
  for (const [url, relevant, sentiment, risk] of verdicts) {
    run("UPDATE mentions SET relevant = ?, sentiment = ?, risk = ?, ai_status = 'done' WHERE item_id = (SELECT id FROM items WHERE url = ?)", relevant, sentiment, risk, url);
  }
  run(
    "UPDATE mentions SET relevant = 1, sentiment = 1, risk = 'high', ai_status = 'done' WHERE project_id = ?",
    em.id,
  );
  return { jzg, hl, em };
}

test("展示模式数据：各项目按天的口碑、今日高风险、近 7 天状态，停用的项目不展示", () => {
  const { jzg, hl } = seed();
  const b = displayBoard({ days: 7 }, NOW);
  assert.equal(b.days, 7);
  assert.equal(b.today, today);
  assert.deepEqual(b.projects.map((p) => p.name), ["九寨沟", "黄龙"]);

  const j = b.projects.find((p) => p.id === jzg.id)!;
  assert.equal(j.daily.length, 7);
  assert.equal(j.daily[6]!.day, today);
  assert.deepEqual({ ...j.daily[6]! }, { day: today, positive: 1, neutral: 0, negative: 2, pending: 0 });
  assert.deepEqual({ ...j.daily[5]! }, { day: shiftDay(today, -1), positive: 0, neutral: 1, negative: 0, pending: 0 });
  assert.equal(j.todayHighRisk, 1);
  assert.deepEqual(j.week, { negative: 2, highRisk: 1 });

  const h = b.projects.find((p) => p.id === hl.id)!;
  assert.equal(h.daily[6]!.negative, 1);
  assert.equal(h.daily[3]!.pending, 1); // 3 天前还没研判
  assert.equal(h.todayHighRisk, 0);
  assert.deepEqual(h.week, { negative: 1, highRisk: 0 });

  // 14 天：10 天前那条差评出现在波形里，但不算近 7 天的状态
  const b14 = displayBoard({ days: 14 }, NOW);
  const j14 = b14.projects.find((p) => p.id === jzg.id)!;
  assert.equal(j14.daily.length, 14);
  assert.equal(j14.daily[3]!.negative, 1);
  assert.deepEqual(j14.week, { negative: 2, highRisk: 1 });

  // 天数不在 7 / 14 / 30 里按 14 天
  assert.equal(displayBoard({ days: 99 }, NOW).days, 14);
  assert.equal(displayBoard({}, NOW).projects[0]!.daily.length, 14);
});

test("展示模式数据：最新负面动态只含展示中的项目，转载折叠，近 7 天", () => {
  const { hl } = seed();
  const titles = (b: DisplayResponse) => b.latestNegative.map((m) => m.item.title);
  const all = titles(displayBoard({}, NOW));
  assert.deepEqual([...all].sort(), ["九寨沟游客排队三小时_四川在线", "黄龙景区停车难"].sort());

  const onlyHl = displayBoard({ projectIds: [hl.id] }, NOW);
  assert.deepEqual(onlyHl.projects.map((p) => p.id), [hl.id]);
  assert.deepEqual(titles(onlyHl), ["黄龙景区停车难"]);

  // 指定的项目都不存在或已停用：不展示任何项目，也没有负面动态
  const none = displayBoard({ projectIds: [9999] }, NOW);
  assert.equal(none.projects.length, 0);
  assert.equal(none.latestNegative.length, 0);
});

test("展示模式：项目参数解析与接口", async () => {
  assert.deepEqual(parseProjectIds("3, 1,abc,3,-2,0"), [3, 1]);
  assert.equal(parseProjectIds(""), null);
  assert.equal(parseProjectIds("abc"), null);
  assert.equal(parseProjectIds(undefined), null);

  const { jzg } = seed();
  const res = await app.request(`/api/display?days=30&projects=${jzg.id}`);
  assert.equal(res.status, 200);
  const body = (await res.json()) as DisplayResponse;
  assert.equal(body.days, 30);
  assert.deepEqual(body.projects.map((p) => p.id), [jzg.id]);
  assert.equal(body.projects[0]!.daily.length, 30);
  assert.ok(body.startedAt && body.generatedAt);

  config.adminPassword = "s3cret";
  assert.equal((await app.request("/api/display")).status, 401);
});

test("登录会话滑动续期：签发超过一天又有访问时换发 7 天的新 Cookie，新签发的不重复换", async () => {
  config.adminPassword = "s3cret";
  const old = signToken({ sub: "admin" }, 5 * 86_400); // 相当于两天前登录
  const res = await app.request("/api/display", { headers: { cookie: `yq_session=${old}` } });
  assert.equal(res.status, 200);
  const set = res.headers.get("set-cookie") ?? "";
  assert.match(set, /^yq_session=/);
  assert.match(set, /Max-Age=604800/);
  const token = set.split(";")[0]!.slice("yq_session=".length);
  const exp = verifySignedToken<{ exp: number }>(decodeURIComponent(token))!.exp;
  assert.ok(exp > Date.now() + 6.9 * 86_400_000);

  const fresh = signToken({ sub: "admin" }, 7 * 86_400 - 60);
  const res2 = await app.request("/api/projects", { headers: { cookie: `yq_session=${fresh}` } });
  assert.equal(res2.status, 200);
  assert.equal(res2.headers.get("set-cookie"), null);

  // 过期的不续
  const expired = signToken({ sub: "admin" }, -10);
  assert.equal((await app.request("/api/projects", { headers: { cookie: `yq_session=${expired}` } })).status, 401);
});
