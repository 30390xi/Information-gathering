import { freshDb } from "./setup.ts";
import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { all, closeDb, get, migrate, run } from "../src/server/db.ts";
import { config } from "../src/server/config.ts";
import { createApp } from "../src/server/app.ts";
import { createProject, getProject, listProjects, updateProject, validateProjectInput } from "../src/server/collect/projects.ts";
import { collectorTasks, ingestItems } from "../src/server/collect/runner.ts";
import { getSource, seedSources, updateSource, validateSourceInput } from "../src/server/collect/sources.ts";
import { cleanReviewPages, normalizeReviewPage } from "../src/server/collect/review-pages.ts";
import { setGlobalBlocklist } from "../src/server/collect/blocklist.ts";
import { previewManual } from "../src/server/collect/manual.ts";
import { setPagePreviewForTest } from "../src/server/collect/content.ts";
import { platformOfUrl } from "../src/server/collect/search/deepseek.ts";
import { buildSystemPrompt, buildUserPayload } from "../src/server/ai/sentiment.ts";
import { getMentionDetail } from "../src/server/queries.ts";
import { createApiKey } from "../src/server/auth.ts";
import { sourceKindText } from "../src/shared/types.ts";

const app = createApp({ serveWeb: false });
const PAGE = "https://you.ctrip.com/sight/jiuzhaigou25/1452.html";

beforeEach(() => {
  freshDb();
  config.adminPassword = "";
});

afterEach(() => setPagePreviewForTest(null));

test("携程景点页链接：统一成 https、去掉参数；认不出的给出看得懂的提示", () => {
  assert.equal(normalizeReviewPage(`${PAGE}?scene=online#comment`), PAGE);
  assert.equal(normalizeReviewPage("you.ctrip.com/sight/jiuzhaigou25/1452.html"), PAGE);
  assert.equal(normalizeReviewPage("http://you.ctrip.com/sight/jiuzhaigou25/1452.html"), PAGE);
  assert.throws(() => normalizeReviewPage("https://m.ctrip.com/webapp/you/gspoi/sight/25/1452.html"), /电脑版/);
  assert.throws(() => normalizeReviewPage("https://www.dianping.com/shop/123"), /暂时还不支持/);
  assert.throws(() => normalizeReviewPage("1452"), /完整链接/);
  assert.throws(() => normalizeReviewPage("https://example.com/sight/a/1.html"), /不是携程景点页/);
  assert.deepEqual(cleanReviewPages(`${PAGE}\n\n ${PAGE}?x=1 \nhttps://you.ctrip.com/sight/songpan/1455.html`), [PAGE, "https://you.ctrip.com/sight/songpan/1455.html"]);
  assert.throws(() => cleanReviewPages(Array.from({ length: 11 }, (_, i) => `https://you.ctrip.com/sight/a/${i}.html`)), /最多 10 个/);
});

test("项目的点评页面：随项目保存，只改别的字段时保留；填错了接口返回 400 和原因", async () => {
  const p = createProject(validateProjectInput({ name: "九寨沟", keywords: ["九寨沟"], reviewPages: [`${PAGE}?scene=online`] }));
  assert.deepEqual(p.reviewPages, [PAGE]);
  assert.deepEqual(updateProject(p.id, validateProjectInput({ description: "九寨沟风景名胜区" }, getProject(p.id)!)).reviewPages, [PAGE]);
  const res = await app.request(`/api/projects/${p.id}`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ reviewPages: ["https://www.meituan.com/x"] }) });
  assert.equal(res.status, 400);
  assert.match(((await res.json()) as { error: string }).error, /暂时还不支持/);
  assert.deepEqual(getProject(p.id)!.reviewPages, [PAGE]);
});

test("升级到 v8：老项目的点评页面为空", () => {
  closeDb();
  migrate(7);
  const now = new Date().toISOString();
  run("INSERT INTO projects (id, name, created_at, updated_at) VALUES (1, '九寨沟', ?, ?)", now, now);
  migrate();
  assert.deepEqual(listProjects()[0]!.reviewPages, []);
});

test("采集任务：黑猫投诉按搜索词、携程点评按景点页；没填景点页、在项目里关掉的没有任务", () => {
  createProject(validateProjectInput({ name: "九寨沟", keywords: ["九寨沟"], reviewPages: [PAGE] }));
  createProject(validateProjectInput({ name: "黄龙", keywords: ["黄龙"], excludedSourceIds: ["heimao"] }));
  const tasks = collectorTasks();
  assert.deepEqual(tasks.map((t) => [t.projectName, t.site]), [
    ["九寨沟", "douyin"],
    ["九寨沟", "xhs"],
    ["九寨沟", "ctrip"],
    ["九寨沟", "heimao"],
    ["黄龙", "douyin"],
    ["黄龙", "xhs"],
  ]);
  const ctrip = tasks.find((t) => t.site === "ctrip")!;
  assert.deepEqual([ctrip.queries, ctrip.pages, ctrip.options], [[], [PAGE], { sort: "latest", within: 7, comments: 0, lowOnly: true }]);
  assert.equal(tasks.find((t) => t.site === "heimao")!.pages, undefined);

  // 在信息源里改：携程好评也要、只看 24 小时内；黑猫投诉只认时间范围
  updateSource("ctrip", validateSourceInput({ config: { site: "ctrip", lowOnly: false, within: 1 } }, getSource("ctrip")!));
  assert.deepEqual(collectorTasks().find((t) => t.site === "ctrip")!.options, { sort: "latest", within: 1, comments: 0, lowOnly: false });
  updateSource("heimao", validateSourceInput({ config: { site: "heimao", within: 7, comments: 9, sort: "general" } }, getSource("heimao")!));
  assert.deepEqual(getSource("heimao")!.config, { site: "heimao", sort: "latest", within: 7, comments: 0 });
  assert.deepEqual(sourceKindText(getSource("ctrip")!), { type: "本机采集器", mode: "按项目里的景点页读取点评" });
  assert.deepEqual(sourceKindText(getSource("manual")!), { type: "手动补录", mode: "在后台手动录入" });
});

test("携程点评：直接收进自己的项目（不看关键词和排除词），别的项目照常按关键词匹配；黑名单照常生效", () => {
  const a = createProject(validateProjectInput({ name: "九寨沟", keywords: ["九寨沟"], excludeWords: ["招聘"], reviewPages: [PAGE] }));
  const b = createProject(validateProjectInput({ name: "黄龙", keywords: ["黄龙"] }));
  setGlobalBlocklist({ authors: ["刷单号"], domains: [] });
  const r = ingestItems({
    sourceId: "ctrip",
    projectId: a.id,
    query: "九寨沟风景区",
    items: [
      { url: `${PAGE}?commentId=1`, title: "观光车排队三个小时", summary: "观光车排队三个小时，景区还在招聘临时工", author: "M33***", siteName: "携程", platform: "review", metrics: { rating: 2 } },
      { url: `${PAGE}?commentId=2`, title: "第二天去了黄龙，人少很多", summary: "第二天去了黄龙，人少很多", author: "游客B", siteName: "携程", platform: "review", metrics: { rating: 3, likes: 5 } },
      { url: `${PAGE}?commentId=3`, title: "好评返现", author: "刷单号", siteName: "携程", platform: "review", metrics: { rating: 5 } },
    ],
  });
  assert.deepEqual({ inserted: r.inserted, matched: r.matched, blocked: r.blocked }, { inserted: 2, matched: 3, blocked: 1 });
  const rows = all<{ project_id: number; via: string; query: string | null; terms: string; title: string }>(
    "SELECT m.project_id, m.via, m.query, m.terms, i.title FROM mentions m JOIN items i ON i.id = m.item_id ORDER BY m.id",
  );
  assert.deepEqual(rows.map((x) => [x.project_id, x.via, x.query, JSON.parse(x.terms), x.title]), [
    [a.id, "page", "九寨沟风景区", [], "观光车排队三个小时"],
    [a.id, "page", "九寨沟风景区", [], "第二天去了黄龙，人少很多"],
    [b.id, "ingest", null, ["黄龙"], "第二天去了黄龙，人少很多"],
  ]);
  // 点评：不抓详情页、不参与转载折叠，打分存在 metrics 里
  const items = all<{ platform: string; title_fp: string; content_status: string; metrics: string }>("SELECT platform, title_fp, content_status, metrics FROM items ORDER BY id");
  assert.deepEqual(items.map((i) => [i.platform, i.title_fp, i.content_status, JSON.parse(i.metrics)]), [
    ["review", "", "skipped", { rating: 2 }],
    ["review", "", "skipped", { rating: 3, likes: 5 }],
  ]);
  const d = getMentionDetail(get<{ id: number }>("SELECT id FROM mentions ORDER BY id LIMIT 1")!.id)!;
  assert.equal(d.via, "page");
  assert.equal(d.item.metrics.rating, 2);
});

test("导出表格最后一列是游客打分", async () => {
  const p = createProject(validateProjectInput({ name: "九寨沟", keywords: ["九寨沟"], reviewPages: [PAGE] }));
  ingestItems({ sourceId: "ctrip", projectId: p.id, query: "九寨沟风景区", items: [{ url: `${PAGE}?commentId=1`, title: "排队太久", platform: "review", metrics: { rating: 2 } }] });
  const csv = await (await app.request(`/api/projects/${p.id}/export.csv?days=0`)).text();
  const [head, row] = csv.replace(/^\uFEFF/, "").trim().split(/\r?\n/);
  assert.ok(head!.endsWith(",入库时间,游客打分"), head);
  assert.ok(row!.endsWith(",2"), row);
});

test("开放接口推送携程点评：打分（可以有半分）随 metrics 入库，超出 1–5 的丢掉", async () => {
  const p = createProject(validateProjectInput({ name: "九寨沟", keywords: ["九寨沟"], reviewPages: [PAGE] }));
  const { key } = createApiKey({ name: "采集器", scopes: ["ingest"], projectIds: null });
  const res = await app.request("/open/v1/ingest", {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
    body: JSON.stringify({
      source: "ctrip",
      projectId: p.id,
      query: "九寨沟风景区",
      items: [
        { url: `${PAGE}?commentId=9`, title: "还行吧", platform: "review", metrics: { rating: 3.5, likes: 2 } },
        { url: `${PAGE}?commentId=10`, title: "打分刻度不对", platform: "review", metrics: { rating: 40 } },
      ],
    }),
  });
  assert.equal(res.status, 200);
  assert.deepEqual(((await res.json()) as { data: { matched: number } }).data.matched, 2);
  assert.deepEqual(all<{ metrics: string }>("SELECT metrics FROM items ORDER BY id").map((r) => JSON.parse(r.metrics)), [{ rating: 3.5, likes: 2 }, {}]);
});

test("AI 研判：点评带上游客打分，提示词里写了点评和投诉怎么判", () => {
  const row = {
    id: 1,
    project_id: 1,
    ai_attempts: 0,
    title: "观光车排队三个小时",
    summary: "观光车排队三个小时，工作人员态度也差",
    content: "",
    author: "M33***",
    site_name: "携程",
    platform: "review",
    published_at: "2026-12-05T02:00:00.000Z",
    metrics: JSON.stringify({ rating: 2, likes: 3 }),
  };
  const [item] = JSON.parse(buildUserPayload([row], [])) as { platform: string; rating?: string }[];
  assert.deepEqual([item!.platform, item!.rating], ["点评", "2/5"]);
  const [plain] = JSON.parse(buildUserPayload([{ ...row, metrics: "{}" }], [])) as Record<string, unknown>[];
  assert.equal("rating" in plain!, false);
  const sys = buildSystemPrompt({ name: "九寨沟", description: "", keywords: ["九寨沟"] }, []);
  assert.match(sys, /平台为「点评」/);
  assert.match(sys, /平台为「投诉」/);
});

test("黑猫投诉：归到「投诉」平台，不去服务器抓详情页（要登录）；补录黑猫投诉的链接也不去抓", async () => {
  const p = createProject(validateProjectInput({ name: "九寨沟", keywords: ["九寨沟"] }));
  ingestItems({
    sourceId: "heimao",
    projectId: p.id,
    query: "九寨沟",
    items: [{ url: "https://tousu.sina.com.cn/complaint/view/17403344206/", title: "九寨沟景区拒绝退票", summary: "投诉对象：九寨沟景区；诉求：退款\n因天气原因未能入园", author: "勇敢喵", platform: "complaint" }],
  });
  assert.deepEqual({ ...get<{ platform: string; content_status: string }>("SELECT platform, content_status FROM items") }, { platform: "complaint", content_status: "skipped" });
  assert.equal(platformOfUrl("https://tousu.sina.com.cn/complaint/view/1/"), "complaint");
  assert.equal(platformOfUrl("https://liuyan.people.com.cn/threads/content?tid=1"), "complaint");

  setPagePreviewForTest(async () => {
    throw new Error("不应该去抓");
  });
  const d = await previewManual("https://tousu.sina.com.cn/complaint/view/17403344206/");
  assert.deepEqual([d.platform, d.fetched, d.siteName], ["complaint", null, "黑猫投诉"]);
  assert.match(d.error!, /要登录/);
  assert.deepEqual(d.existing.map((e) => e.projectName), ["九寨沟"]);
});

test("升级时：停用了抖音和小红书（不用采集器）的老系统，新加的黑猫投诉、携程点评也默认停用", () => {
  run("DELETE FROM sources WHERE id IN ('heimao', 'ctrip')");
  run("UPDATE sources SET enabled = 0 WHERE id IN ('douyin', 'xhs')");
  seedSources();
  assert.deepEqual([getSource("heimao")!.enabled, getSource("ctrip")!.enabled], [false, false]);
  // 还在用采集器的照常启用
  run("DELETE FROM sources WHERE id IN ('heimao', 'ctrip')");
  run("UPDATE sources SET enabled = 1 WHERE id = 'douyin'");
  seedSources();
  assert.deepEqual([getSource("heimao")!.enabled, getSource("ctrip")!.enabled], [true, true]);
});
