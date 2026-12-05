import { freshDb } from "./setup.ts";
import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { get, run } from "../src/server/db.ts";
import { config } from "../src/server/config.ts";
import { createApp } from "../src/server/app.ts";
import { beijingDay, createProject, validateProjectInput } from "../src/server/collect/projects.ts";
import { ingestItems } from "../src/server/collect/runner.ts";
import { setSearchRunnerForTest } from "../src/server/collect/search/index.ts";
import { updateAiSettings, updateBriefSchedule } from "../src/server/settings.ts";
import { setBriefAiForTest } from "../src/server/brief/compose.ts";
import { renderChat, type BriefMeta } from "../src/server/brief/markdown.ts";
import { beijingClock, briefTitle, briefWindow, rangeText, shiftDay } from "../src/server/brief/period.ts";
import { createChannel, listChannels, pushBrief, setPushFetchForTest, validateChannelInput } from "../src/server/brief/push.ts";
import { briefQueueIdle, briefTick, createBrief } from "../src/server/brief/service.ts";
import { getBrief, listBriefs } from "../src/server/brief/store.ts";
import type { BriefContent, BriefView, Metrics } from "../src/shared/types.ts";

type RawItemLike = { url: string; title: string; summary?: string; publishedAt: string; metrics?: Metrics };

const app = createApp({ serveWeb: false });

beforeEach(() => {
  freshDb();
  config.adminPassword = "";
  setSearchRunnerForTest(async () => []);
  setBriefAiForTest(null);
  setPushFetchForTest(null);
});

afterEach(() => {
  setBriefAiForTest(null);
  setPushFetchForTest(null);
});

const DAY = 86_400_000;
const today = beijingDay(new Date());
const yesterday = shiftDay(today, -1);
const dayBefore = shiftDay(today, -2);
/** 北京时间某天的某个时刻 */
const at = (day: string, hm = "10:00") => new Date(`${day}T${hm}:00+08:00`).toISOString();

function project(name: string, keywords: string[]) {
  return createProject(validateProjectInput({ name, keywords }));
}

/** 推送进一条内容，再直接写上 AI 结论（省掉真实研判） */
function add(item: RawItemLike, verdict: { score?: number; category?: string; risk?: string; relevant?: boolean; pending?: boolean; deleted?: boolean } = {}) {
  ingestItems({ sourceId: "push", projectId: null, query: null, items: [{ url: item.url, title: item.title, summary: item.summary ?? "", publishedAt: item.publishedAt, metrics: item.metrics }] });
  const itemId = get<{ id: number }>("SELECT id FROM items WHERE url = ?", item.url)!.id;
  if (verdict.pending) return itemId;
  run(
    `UPDATE mentions SET ai_status = 'done', relevant = ?, sentiment = ?, category = ?, risk = ?, ai_summary = ?, deleted_at = ? WHERE item_id = ?`,
    verdict.relevant === false ? 0 : 1, verdict.score ?? 3, verdict.category ?? "新闻资讯", verdict.risk ?? "none", item.summary ?? null,
    verdict.deleted ? new Date().toISOString() : null, itemId,
  );
  return itemId;
}

/** 九寨沟：昨天 7 条相关（差评 4：同一件排队的事被转载 3 次 + 1 条票务），前天 2 条；峨眉山：昨天 1 条 */
function seed() {
  const jzg = project("九寨沟", ["九寨沟"]);
  const ems = project("峨眉山", ["峨眉山"]);
  const queue = "九寨沟观光车排队超过三小时游客不满";
  add({ url: "https://a.example.com/1", title: `${queue}_四川在线`, summary: "国庆期间观光车候车超 3 小时", publishedAt: at(yesterday, "09:00"), metrics: { comments: 300, shares: 120 } }, { score: 1, category: "排队拥堵", risk: "high" });
  add({ url: "https://b.example.com/2", title: `${queue} - 网易新闻`, publishedAt: at(yesterday, "11:00") }, { score: 2, category: "排队拥堵", risk: "medium" });
  add({ url: "https://c.example.com/3", title: `${queue}｜封面新闻`, publishedAt: at(yesterday, "12:00") }, { score: 2, category: "排队拥堵", risk: "medium" });
  add({ url: "https://d.example.com/4", title: "九寨沟门票退票难，客服电话打不通", summary: "游客反映退票流程繁琐", publishedAt: at(yesterday, "15:00") }, { score: 2, category: "票务价格", risk: "low" });
  add({ url: "https://e.example.com/5", title: "九寨沟冬季美景刷屏", publishedAt: at(yesterday, "16:00") }, { score: 5, category: "宣传推广" });
  add({ url: "https://e.example.com/6", title: "九寨沟雪景攻略", publishedAt: at(yesterday, "17:00") }, { score: 4, category: "攻略种草" });
  add({ url: "https://e.example.com/7", title: "九寨沟发布冬季开放时间", publishedAt: at(yesterday, "18:00") }, { score: 3 });
  add({ url: "https://e.example.com/8", title: "九寨沟路小吃店（与景区无关）", publishedAt: at(yesterday, "19:00") }, { score: 3, relevant: false });
  add({ url: "https://e.example.com/9", title: "九寨沟已删除的一条差评", publishedAt: at(yesterday, "20:00") }, { score: 1, category: "服务质量", deleted: true });
  add({ url: "https://f.example.com/10", title: "九寨沟周末排队较长", publishedAt: at(dayBefore, "10:00") }, { score: 2, category: "排队拥堵", risk: "low" });
  add({ url: "https://f.example.com/11", title: "九寨沟秋色正浓", publishedAt: at(dayBefore, "11:00") }, { score: 5 });
  add({ url: "https://g.example.com/12", title: "峨眉山金顶日出", publishedAt: at(yesterday, "07:00") }, { score: 5 });
  return { jzg, ems };
}

async function generate(req: Parameters<typeof createBrief>[0]): Promise<BriefView> {
  const v = createBrief(req);
  assert.equal(v.status, "generating");
  await briefQueueIdle();
  return getBrief(v.id)!;
}

test("统计区间：日报、周报、还没结束的今天，以及标题", () => {
  const now = new Date(`${today}T15:20:00+08:00`);
  const d = briefWindow("daily", yesterday, now);
  assert.equal(d.start, new Date(`${yesterday}T00:00:00+08:00`).toISOString());
  assert.equal(d.end, new Date(`${today}T00:00:00+08:00`).toISOString());
  assert.equal(d.partial, false);
  assert.equal(Date.parse(d.start) - Date.parse(d.prevStart), DAY);
  const t = briefWindow("daily", today, now);
  assert.equal(t.partial, true);
  assert.equal(t.end, now.toISOString());
  assert.equal(t.prevEnd, new Date(now.getTime() - DAY).toISOString(), "今天截至 15:20 对比昨天截至 15:20");
  assert.match(rangeText(t, now), /00:00 – 15:20$/);
  const w = briefWindow("weekly", yesterday, now);
  assert.equal(Date.parse(w.end) - Date.parse(w.start), 7 * DAY);
  assert.equal(Date.parse(w.start) - Date.parse(w.prevStart), 7 * DAY);
  assert.match(briefTitle("九寨沟", "daily", today, t, now), /^九寨沟舆情日报 · \d+月\d+日（截至 15:20）$/);
  assert.match(briefTitle(null, "weekly", yesterday, w, now), /^舆情周报 · \d+月\d+日–\d+月\d+日$/);
  assert.throws(() => briefWindow("daily", today, new Date(`${today}T00:00:00+08:00`)), /还没开始/);
});

test("汇总日报：声量与环比、差评、高风险、各景区、负面事件归并、槽点归类（AI 撰写）", async () => {
  seed();
  let payload = "";
  setBriefAiForTest(async ({ user }) => {
    payload = user;
    return {
      model: "deepseek-test",
      content: JSON.stringify({
        headline: "九寨沟观光车排队问题集中爆发，差评较前一日增加 3 条。",
        overview: "排队问题被多家媒体转载，需尽快回应。",
        events: [{ title: "观光车排队超三小时", project: "九寨沟", refs: [0], summary: "多家媒体报道候车超 3 小时。", level: "high", suggestion: "增开观光车并发布客流提示。" }, { title: "编造的事件", refs: [99] }],
        complaints: [{ category: "排队拥堵", points: "观光车候车时间过长" }],
        suggestions: ["高峰时段增开观光车", "公布退票流程与客服渠道"],
      }),
    };
  });
  const v = await generate({ scope: "all", projectId: null, period: "daily", endDay: yesterday, trigger: "manual" });
  assert.equal(v.status, "ready", v.error ?? "");
  const c = v.content!;
  assert.deepEqual(
    { total: c.current.total, negative: c.current.negative, positive: c.current.positive, high: c.current.highRisk },
    { total: 8, negative: 4, positive: 3, high: 1 },
    "不相关的和已删除的不计入",
  );
  assert.deepEqual({ total: c.previous.total, negative: c.previous.negative }, { total: 2, negative: 1 });
  assert.equal(c.compareText, "前一日");
  assert.deepEqual(c.projects.map((p) => [p.name, p.current.total, p.previous.total]), [["九寨沟", 7, 2], ["峨眉山", 1, 0]]);
  // 负面候选：同一件事的 3 条转载合成一组排在最前
  const sent = JSON.parse(payload) as { negatives: { index: number; 标题: string; 相关条数: number; 风险: string }[] };
  assert.equal(sent.negatives[0]!.相关条数, 3);
  assert.equal(sent.negatives[0]!.风险, "高");
  assert.equal(sent.negatives.length, 2, "排队一组 + 票务一组");
  // AI 只能引用候选：编造的事件（refs 越界）被丢掉
  assert.equal(c.writer, "ai");
  assert.equal(v.aiModel, "deepseek-test");
  assert.equal(c.events.length, 1);
  assert.equal(c.events[0]!.count, 3);
  assert.equal(c.events[0]!.refs[0]!.url, "https://a.example.com/1", "代表条目是风险最高的首发");
  assert.deepEqual(c.complaints.map((x) => [x.category, x.count, x.previous]), [["排队拥堵", 3, 1], ["票务价格", 1, 0]]);
  assert.equal(c.complaints[0]!.points, "观光车候车时间过长");
  assert.equal(c.complaints[1]!.points, "游客反映退票流程繁琐", "AI 没概括的类别用典型内容的摘要");
  assert.deepEqual(c.suggestions, ["高峰时段增开观光车", "公布退票流程与客服渠道"]);
  // Markdown 全文与纯文本
  for (const s of ["# 舆情日报", "## 一、总体态势", "## 二、各景区声量变化", "## 三、核心负面事件 Top 3", "## 四、高频槽点", "## 五、应对建议", "| 九寨沟 | 7 | ↑250% | 4 |", "[九寨沟观光车排队超过三小时游客不满＿四川在线](https://a.example.com/1)"]) {
    assert.ok(v.markdown.includes(s), `Markdown 里应有：${s}\n${v.markdown}`);
  }
  assert.ok(v.text.includes("【核心负面事件】") && !v.text.includes("**"), "纯文本版没有 Markdown 符号");
});

test("没配 AI 时按规则生成；AI 返回乱码时也退回规则", async () => {
  seed();
  let v = await generate({ scope: "all", projectId: null, period: "daily", endDay: yesterday, trigger: "manual" });
  let c = v.content!;
  assert.equal(c.writer, "rule");
  assert.match(c.aiError ?? "", /AI 未配置/);
  assert.match(c.headline, /声量 8 条，较前一日上升 300%；差评 4 条；高风险 1 条/);
  assert.equal(c.events.length, 2);
  assert.equal(c.events[0]!.level, "high");
  assert.ok(c.suggestions.some((s) => s.includes("观光车")), "排队类差评给出对应建议");
  assert.ok(v.markdown.includes("AI 未配置"));

  setBriefAiForTest(async () => ({ model: "x", content: "抱歉，我无法完成" }));
  v = await generate({ scope: "all", projectId: null, period: "daily", endDay: yesterday, trigger: "manual" });
  c = v.content!;
  assert.equal(c.writer, "rule");
  assert.match(c.aiError ?? "", /AI 撰写失败/);
  assert.equal(v.status, "ready");
});

test("项目周报：只统计本项目，带 7 天每日分布；没有舆情时也能生成", async () => {
  const { jzg, ems } = seed();
  const v = await generate({ scope: "project", projectId: jzg.id, period: "weekly", endDay: yesterday, trigger: "manual" });
  const c = v.content!;
  assert.equal(v.projectName, "九寨沟");
  assert.equal(c.current.total, 9, "前天和昨天的都在这 7 天里");
  assert.equal(c.projects.length, 0);
  assert.equal(c.daily.length, 7);
  assert.equal(c.daily.at(-1)!.day, yesterday);
  assert.equal(c.daily.at(-1)!.negative, 4);
  assert.ok(!v.markdown.includes("各景区声量变化"));

  const empty = await generate({ scope: "project", projectId: ems.id, period: "daily", endDay: dayBefore, trigger: "manual" });
  assert.equal(empty.content!.current.total, 0);
  assert.match(empty.content!.headline, /没有采集到/);
  assert.ok(empty.markdown.includes("本期没有负面事件"));
});

test("群消息版：超过字节上限时逐级精简，保留结尾链接", () => {
  const counts = { total: 120, positive: 50, neutral: 40, negative: 30, pending: 0, highRisk: 2, mediumRisk: 3, avgScore: 3.2 };
  const long = "很长的内容".repeat(40);
  const content: BriefContent = {
    compareText: "前一日",
    current: counts,
    previous: { ...counts, total: 100 },
    daily: [],
    platforms: [],
    projects: Array.from({ length: 25 }, (_, i) => ({ projectId: i + 1, name: `景区${i + 1}号`, current: counts, previous: counts })),
    headline: "总体平稳",
    overview: long,
    events: Array.from({ length: 3 }, (_, i) => ({
      title: `事件${i}`,
      projectName: "景区1号",
      summary: long,
      level: "high" as const,
      suggestion: long,
      count: 3,
      refs: [{ mentionId: 1, projectId: 1, projectName: "景区1号", title: "t", url: "https://x.example.com/a(b)", source: "s", platform: "news" as const, publishedAt: new Date().toISOString() }],
    })),
    complaints: Array.from({ length: 6 }, (_, i) => ({ category: `类别${i}`, count: 5, previous: 1, share: 0.1, points: long, refs: [] })),
    suggestions: Array.from({ length: 5 }, () => long),
    writer: "ai",
    aiError: null,
  };
  const w = briefWindow("daily", yesterday);
  const meta: BriefMeta = { id: 7, title: "舆情日报", scope: "all", period: "daily", window: w, generatedAt: new Date().toISOString(), trigger: "schedule", aiModel: null };
  const full = renderChat(meta, content, { flavor: "markdown", link: "http://10.0.0.8:8788/#/briefs/7" });
  assert.ok(Buffer.byteLength(full) > 4000);
  const fit = renderChat(meta, content, { flavor: "markdown", link: "http://10.0.0.8:8788/#/briefs/7", maxBytes: 4000 });
  assert.ok(Buffer.byteLength(fit) <= 4000, `${Buffer.byteLength(fit)} 字节`);
  assert.ok(fit.endsWith("[查看完整简报](http://10.0.0.8:8788/#/briefs/7)"));
  assert.ok(fit.includes("https://x.example.com/a%28b%29") || !fit.includes("x.example.com"), "链接里的括号要转义");
});

test("定时生成：到点生成前一天的日报一次，不重复；周报只在设定的星期几；AI 还在研判时最多等 30 分钟", async () => {
  seed();
  const base = new Date(`${today}T12:00:00+08:00`);
  const todayWeekday = beijingClock(base).weekday;
  updateBriefSchedule({ daily: { enabled: true, hour: 8 }, weekly: { enabled: true, weekday: todayWeekday === 7 ? 1 : todayWeekday + 1, hour: 9 }, overview: true, projects: false });
  briefTick(new Date(`${today}T07:59:00+08:00`));
  assert.equal(listBriefs({}).total, 0, "还没到点");
  briefTick(new Date(`${today}T08:01:00+08:00`));
  briefTick(new Date(`${today}T08:02:00+08:00`));
  await briefQueueIdle();
  let list = listBriefs({}).items;
  assert.equal(list.length, 1, "到点只生成一份");
  assert.deepEqual([list[0]!.period, list[0]!.endDay, list[0]!.trigger, list[0]!.scope], ["daily", yesterday, "schedule", "all"]);

  // 周报：今天就是设定的星期几；同时为每个项目各生成一份
  updateBriefSchedule({ weekly: { enabled: true, weekday: todayWeekday, hour: 9 }, projects: true });
  briefTick(new Date(`${today}T09:30:00+08:00`));
  await briefQueueIdle();
  list = listBriefs({ period: "weekly" }).items;
  assert.equal(list.length, 3, "汇总 1 份 + 两个项目各 1 份");
  assert.ok(list.every((b) => b.endDay === yesterday && b.status === "ready"));
  assert.equal(listBriefs({ period: "daily" }).total, 1, "日报已经生成过，不会因为打开了项目简报再补");

  // AI 可用且区间里还有待研判的内容：先等，超过 30 分钟就不等了
  run("DELETE FROM briefs");
  run("DELETE FROM settings WHERE key LIKE 'brief_last_%'");
  updateAiSettings({ apiKey: "sk-test" });
  setBriefAiForTest(async () => ({ model: "m", content: JSON.stringify({ headline: "测试", events: [], complaints: [], suggestions: [] }) }));
  add({ url: "https://h.example.com/pending", title: "九寨沟一条还没研判的内容", publishedAt: at(yesterday, "22:00") }, { pending: true });
  updateBriefSchedule({ projects: false, weekly: { enabled: false } });
  briefTick(new Date(`${today}T08:05:00+08:00`));
  assert.equal(listBriefs({}).total, 0, "等 AI 研判完");
  briefTick(new Date(`${today}T08:31:00+08:00`));
  await briefQueueIdle();
  assert.equal(listBriefs({}).total, 1);
  assert.equal(getBrief(listBriefs({}).items[0]!.id)!.content!.current.pending, 1);
});

type Captured = { url: string; headers: Record<string, string>; body: string };

test("推送：企业微信、钉钉加签、飞书加签、自定义 Webhook 签名；按规则挑渠道；失败要记下来", async () => {
  const { ems } = seed();
  updateBriefSchedule({ siteUrl: "http://10.0.0.8:8788/" });
  const sent: Captured[] = [];
  let reply: Record<string, unknown> = { errcode: 0, errmsg: "ok" };
  setPushFetchForTest((async (url: string | URL, init?: RequestInit) => {
    sent.push({ url: String(url), headers: init!.headers as Record<string, string>, body: String(init!.body) });
    return new Response(JSON.stringify(reply), { status: 200 });
  }) as typeof fetch);
  const mk = (raw: Record<string, unknown>) => createChannel(validateChannelInput(raw));
  const wecom = mk({ name: "管理层群", type: "wecom", url: "https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=wecom-secret-key" });
  mk({ name: "钉钉群", type: "dingtalk", url: "https://oapi.dingtalk.com/robot/send?access_token=tok", secret: "SECding" });
  mk({ name: "飞书群", type: "feishu", url: "https://open.feishu.cn/open-apis/bot/v2/hook/abc", secret: "fs-secret" });
  mk({ name: "自家平台", type: "webhook", url: "https://platform.example.com/hooks/brief", secret: "wh-secret" });
  mk({ name: "峨眉山群", type: "wecom", url: "https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=other", includeOverview: false, projects: [ems.id] });
  mk({ name: "只要周报", type: "wecom", url: "https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=weekly", periods: ["weekly"] });
  assert.ok(!JSON.stringify(listChannels()).includes("wecom-secret-key"), "地址里的密钥不外露");
  assert.throws(() => validateChannelInput({ name: "x", type: "wecom", url: "ftp://a" }), /http/);
  assert.throws(() => validateChannelInput({ name: "x", type: "wecom", url: "https://a.example.com", includeOverview: false, projects: "none" }), /选择要推送的简报/);

  // 定时生成的汇总日报：生成后自动推送到匹配的 4 个渠道
  const v = await generate({ scope: "all", projectId: null, period: "daily", endDay: yesterday, trigger: "schedule", autoPush: true });
  assert.deepEqual(sent.map((s) => new URL(s.url).host), ["qyapi.weixin.qq.com", "oapi.dingtalk.com", "open.feishu.cn", "platform.example.com"]);
  const [wx, dd, fs, wh] = sent as [Captured, Captured, Captured, Captured];
  const wxBody = JSON.parse(wx.body) as { msgtype: string; markdown: { content: string } };
  assert.equal(wxBody.msgtype, "markdown");
  assert.ok(wxBody.markdown.content.startsWith(`**${v.title}**`));
  assert.ok(Buffer.byteLength(wxBody.markdown.content) <= 4096);
  assert.ok(wxBody.markdown.content.includes(`[查看完整简报](http://10.0.0.8:8788/#/briefs/${v.id})`));

  const ddUrl = new URL(dd.url);
  const ts = ddUrl.searchParams.get("timestamp")!;
  assert.equal(ddUrl.searchParams.get("access_token"), "tok");
  assert.equal(ddUrl.searchParams.get("sign"), createHmac("sha256", "SECding").update(`${ts}\nSECding`).digest("base64"));
  assert.equal((JSON.parse(dd.body) as { markdown: { title: string } }).markdown.title, v.title);

  const fsBody = JSON.parse(fs.body) as { timestamp: string; sign: string; msg_type: string; card: { header: { template: string } } };
  assert.equal(fsBody.msg_type, "interactive");
  assert.equal(fsBody.sign, createHmac("sha256", `${fsBody.timestamp}\nfs-secret`).update("").digest("base64"));
  assert.equal(fsBody.card.header.template, "red", "有高风险时卡片头用红色");

  assert.equal(wh.headers["x-yuqing-signature"], `sha256=${createHmac("sha256", "wh-secret").update(wh.body).digest("hex")}`);
  const whBody = JSON.parse(wh.body) as { event: string; brief: { id: number; markdown: string; events: unknown[] } };
  assert.equal(whBody.event, "brief.ready");
  assert.equal(whBody.brief.id, v.id);
  assert.ok(whBody.brief.markdown.includes("核心负面事件"));

  const pushed = getBrief(v.id)!;
  assert.equal(pushed.pushLog.length, 4);
  assert.ok(pushed.pushLog.every((r) => r.ok));

  // 手动推送到指定渠道；对方返回业务错误时记为失败
  sent.length = 0;
  reply = { errcode: 93000, errmsg: "invalid webhook url" };
  const results = await pushBrief(v.id, [wecom.id]);
  assert.equal(results.length, 1);
  assert.equal(results[0]!.ok, false);
  assert.match(results[0]!.error!, /企业微信群机器人返回错误 93000：invalid webhook url/);
  assert.equal(listChannels().find((c) => c.id === wecom.id)!.lastOk, false);
  assert.equal(getBrief(v.id)!.pushLog.length, 5);
});

test("接口：后台生成、列表、导出 Markdown、删除；开放接口按密钥的项目范围限制", async () => {
  const { jzg, ems } = seed();
  const call = async (method: string, path: string, opts: { body?: unknown; headers?: Record<string, string> } = {}) => {
    const res = await app.request(path, { method, headers: { "content-type": "application/json", ...(opts.headers ?? {}) }, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) });
    const text = await res.text();
    let json: Record<string, unknown> = {};
    try {
      json = JSON.parse(text) as Record<string, unknown>;
    } catch {
      /* Markdown */
    }
    return { status: res.status, json, text, headers: res.headers };
  };

  assert.match(String((await call("POST", "/api/briefs", { body: { period: "monthly" } })).json.error), /daily/);
  assert.match(String((await call("POST", "/api/briefs", { body: { period: "daily", endDay: shiftDay(today, 1) } })).json.error), /不能晚于今天/);
  assert.match(String((await call("POST", "/api/briefs", { body: { endDay: "2026-13-01" } })).json.error), /YYYY-MM-DD/);

  const created = await call("POST", "/api/briefs", { body: { period: "daily", endDay: yesterday } });
  assert.equal(created.status, 200);
  assert.equal(created.json.status, "generating");
  await briefQueueIdle();
  const id = created.json.id as number;
  const detail = await call("GET", `/api/briefs/${id}`);
  assert.equal(detail.json.status, "ready");
  const list = await call("GET", "/api/briefs?scope=all");
  assert.equal(list.json.total, 1);
  assert.equal((list.json.items as { headline: string }[])[0]!.headline, (detail.json.content as { headline: string }).headline);
  const md = await call("GET", `/api/briefs/${id}/export.md`);
  assert.match(md.headers.get("content-type") ?? "", /text\/markdown/);
  assert.match(md.headers.get("content-disposition") ?? "", /attachment; filename\*=UTF-8''/);
  assert.ok(md.text.startsWith("# 舆情日报"));

  // 重新生成：状态回到生成中，生成完还是同一份
  assert.equal((await call("POST", `/api/briefs/${id}/regenerate`)).json.status, "generating");
  await briefQueueIdle();
  assert.equal((await call("GET", `/api/briefs/${id}`)).json.status, "ready");

  // 设置：系统访问地址校验
  assert.equal((await call("PUT", "/api/settings/brief", { body: { siteUrl: "10.0.0.8" } })).status, 400);
  assert.equal((await call("PUT", "/api/settings/brief", { body: { siteUrl: "http://10.0.0.8:8788/#/" } })).json.siteUrl, "http://10.0.0.8:8788");

  // 开放接口
  const all = (await call("POST", "/api/apikeys", { body: { name: "平台", scopes: ["read"] } })).json.key as string;
  const limited = (await call("POST", "/api/apikeys", { body: { name: "九寨沟平台", scopes: ["read"], projectIds: [jzg.id] } })).json.key as string;
  const A = { authorization: `Bearer ${all}` };
  const L = { authorization: `Bearer ${limited}` };
  const open = await call("GET", `/open/v1/briefs/${id}`, { headers: A });
  assert.equal((open.json.data as { url: string }).url, `http://10.0.0.8:8788/#/briefs/${id}`);
  assert.ok(((open.json.data as { events: unknown[] }).events).length > 0);
  assert.equal((await call("GET", `/open/v1/briefs/${id}`, { headers: L })).status, 404, "限定了项目的密钥看不到汇总简报");
  assert.equal((await call("POST", "/open/v1/briefs", { headers: L, body: { period: "daily" } })).status, 403);
  assert.equal((await call("POST", "/open/v1/briefs", { headers: L, body: { period: "daily", projectId: ems.id } })).status, 404);

  const gen = await call("POST", "/open/v1/briefs", { headers: L, body: { period: "weekly", projectId: jzg.id, endDay: yesterday, wait: true } });
  assert.equal(gen.status, 200);
  const brief = gen.json.data as { id: number; status: string; trigger: string; projectName: string; markdown: string };
  assert.deepEqual([brief.status, brief.trigger, brief.projectName], ["ready", "api", "九寨沟"]);
  const mine = await call("GET", "/open/v1/briefs", { headers: L });
  assert.deepEqual((mine.json.data as { id: number }[]).map((b) => b.id), [brief.id], "列表里只有自己项目的简报");
  const latest = await call("GET", `/open/v1/briefs/latest?project_id=${jzg.id}&format=markdown`, { headers: L });
  assert.match(latest.headers.get("content-type") ?? "", /text\/markdown/);
  assert.ok(latest.text.startsWith("# 九寨沟舆情周报"));
  assert.equal((await call("GET", "/open/v1/briefs/latest?scope=all", { headers: A })).status, 200);

  assert.equal((await call("DELETE", `/api/briefs/${id}`)).json.ok, true);
  assert.equal((await call("GET", `/api/briefs/${id}`)).status, 404);
});
