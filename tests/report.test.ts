import { freshDb } from "./setup.ts";
import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { get, run } from "../src/server/db.ts";
import { config } from "../src/server/config.ts";
import { createApp } from "../src/server/app.ts";
import { beijingDay, createProject, validateProjectInput } from "../src/server/collect/projects.ts";
import { ingestItems } from "../src/server/collect/runner.ts";
import { shiftDay } from "../src/server/brief/period.ts";
import { setReportAiForTest } from "../src/server/report/compose.ts";
import { reportQueueIdle, reportTick } from "../src/server/report/service.ts";
import { reportBlocks } from "../src/server/report/render.ts";
import { readZip } from "../src/server/lib/zip.ts";
import { readXlsx, writeXlsx } from "../src/server/lib/xlsx.ts";
import { docxParagraphs } from "../src/server/lib/docx.ts";
import { parseCsv, parseImportFile, parseImportTime } from "../src/server/collect/import.ts";
import { normalizeSection, parsePaperArticle, parsePaperLayout } from "../src/server/collect/paper.ts";
import { backfillsIdle, createBackfill, monthWindows, setBackfillFetchersForTest } from "../src/server/collect/official.ts";
import { updateTibetSettings } from "../src/server/tibet/settings.ts";
import type { Metrics, Platform, ReportView } from "../src/shared/types.ts";

const app = createApp({ serveWeb: false });
const req = (path: string, init?: RequestInit) => app.request(path, init);
const json = async <T>(path: string, init?: RequestInit) => (await (await req(path, init)).json()) as T;
const post = (path: string, body: unknown) => req(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

beforeEach(() => {
  freshDb();
  config.adminPassword = "";
  setReportAiForTest(null);
  setBackfillFetchersForTest(null);
});
afterEach(() => {
  setReportAiForTest(null);
  setBackfillFetchersForTest(null);
});

const today = beijingDay(new Date());
const yesterday = shiftDay(today, -1);
const at = (day: string, hm = "10:00") => new Date(`${day}T${hm}:00+08:00`).toISOString();

type Seed = { url: string; title: string; day: string; score: number; platform?: Platform; author?: string; metrics?: Metrics; summary?: string };

function seed(items: Seed[]) {
  const p = createProject(validateProjectInput({ name: "西藏文旅", keywords: ["西藏", "拉萨", "林芝", "日喀则", "珠峰", "纳木错", "冬游西藏", "山南"] }));
  ingestItems({
    sourceId: "push",
    projectId: null,
    query: null,
    items: items.map((x) => ({ url: x.url, title: x.title, summary: x.summary ?? x.title, publishedAt: at(x.day), platform: x.platform, author: x.author, metrics: x.metrics })),
  });
  for (const x of items) {
    const id = get<{ id: number }>("SELECT id FROM items WHERE url = ?", x.url)!.id;
    run("UPDATE mentions SET ai_status = 'done', relevant = 1, sentiment = ?, ai_summary = ? WHERE item_id = ?", x.score, x.summary ?? null, id);
  }
  return p;
}

const SAMPLE: Seed[] = [
  { url: "https://weibo.com/1/a", title: "自驾珠峰遭拦，游客告景区要路权", day: yesterday, score: 1, platform: "weibo", author: "小刘环游记", metrics: { views: 120_000, shares: 6000, comments: 2100, likes: 9000 }, summary: "博主自驾经S515省道前往珠峰被拦，起诉景区。" },
  { url: "https://www.xiaohongshu.com/explore/2", title: "冬天别来阿里了，一点不好玩，西藏太冷", day: yesterday, score: 2, platform: "xhs", metrics: { likes: 14 } },
  { url: "https://tousu.sina.com.cn/complaint/view/3/", title: "拉萨某旅行社退款难", day: yesterday, score: 1, platform: "complaint" },
  { url: "https://www.douyin.com/video/4", title: "冬游西藏 林芝南迦巴瓦日照金山", day: yesterday, score: 5, platform: "douyin", author: "央视新闻", metrics: { views: 126_000, likes: 9296, shares: 1546 } },
  { url: "http://paper.people.com.cn/rmrb/pc/content/202612/09/content_9.html", title: "走！现在去林芝", day: yesterday, score: 5, metrics: {} },
  { url: "https://news.example.com/6", title: "西藏纳木错景区冬季开放时间调整", day: yesterday, score: 3 },
  { url: "https://news.example.com/7", title: "西藏旅游市场平稳", day: shiftDay(yesterday, -1), score: 3 },
];

async function generate(body: Record<string, unknown>): Promise<ReportView> {
  const r = await post("/api/reports", body);
  assert.equal(r.status, 200, await r.clone().text());
  const v = (await r.json()) as ReportView;
  await reportQueueIdle();
  return json<ReportView>(`/api/reports/${v.id}`);
}

test("日报：导语数字、负面表格（等级排序、地市标签）、没有负面的地市、正面表格、专题、规则研判、Word 版式", async () => {
  seed(SAMPLE);
  updateTibetSettings({ report: { issueNext: { daily: 162 }, dept: "文化融合发展处" } });
  const v = await generate({ kind: "daily", endDay: yesterday });
  assert.equal(v.status, "ready", v.error ?? "");
  assert.equal(v.issueNo, 162);
  const c = v.content!;
  assert.deepEqual(c.counts, { total: 6, positive: 2, neutral: 1, negative: 3, pending: 0 });
  assert.deepEqual(c.previous, { total: 1, positive: 0, neutral: 1, negative: 0, pending: 0 });
  assert.match(c.lead, /监测时段内文化融合发展处捕获西藏文旅相关有效信息6条/);
  assert.match(c.lead, /负面舆情3条（占比50\.00%）/);
  assert.match(c.lead, /出现Ⅰ、Ⅱ级负面舆情1条/);
  assert.equal(c.negatives[0]!.title, "自驾珠峰遭拦，游客告景区要路权", "Ⅰ级排最前");
  assert.equal(c.negatives[0]!.level, "l1");
  assert.equal(c.negatives[0]!.tag, "日喀则");
  assert.equal(c.negatives.find((r) => r.platform === "complaint")!.level, "l4");
  assert.deepEqual(c.quietRegions, ["昌都", "林芝", "山南", "那曲"], "没有负面的地市");
  assert.equal(c.positives[0]!.title, "冬游西藏 林芝南迦巴瓦日照金山");
  assert.equal(c.topic?.total, 1);
  assert.match(c.topic!.text, /“冬游西藏”相关词条信息1条/);
  assert.equal(c.writer, "rule");
  assert.ok(c.analysis.length >= 3);
  assert.equal(c.risks.length, 3);
  // Word
  const d = await req(`/api/reports/${v.id}/export.docx`);
  assert.equal(d.status, 200);
  assert.match(decodeURIComponent(d.headers.get("content-disposition") ?? ""), /日报第162期/);
  const paras = docxParagraphs(readZip(Buffer.from(await d.arrayBuffer())));
  const text = paras.join("\n");
  for (const s of ["内部资料", "西藏文旅舆情", "监测日报", "（第162期）", "一、负面舆情top", "二、正面舆情top", "三、冬游西藏", "四、重点舆情问题分析", "五、综合风险研判预判", "（日喀则）自驾珠峰遭拦，游客告景区要路权", "12.0万", "无本地新发文旅相关舆情信息", "报送："]) {
    assert.ok(text.includes(s), `Word 里应有「${s}」`);
  }
  // Excel
  const x = await req(`/api/reports/${v.id}/export.xlsx`);
  const sheets = readXlsx(Buffer.from(await x.arrayBuffer()));
  assert.deepEqual(sheets.map((s) => s.name).slice(0, 4), ["舆情明细", "负面舆情", "正面舆情", "地市统计"]);
  assert.equal(sheets[0]!.rows.length, 2 + 6, "标题行 + 表头 + 6 条");
});

test("日报：AI 撰写的分析只能引用系统给出的条目；AI 失败时按规则生成", async () => {
  seed(SAMPLE);
  updateTibetSettings({});
  let payload = "";
  setReportAiForTest(async ({ user }) => {
    payload = user;
    return {
      content: JSON.stringify({
        analysis: [{ ref: 0, heading: "珠峰S515省道自驾拦截起诉事件持续传播", body: "案件尚处于司法审理阶段。" }, { ref: 99, heading: "编造的", body: "不存在" }],
        shortRisks: ["珠峰维权事件二次传播风险。"],
        longRisk: "零散舆情叠加。",
        overall: "整体可控。",
        topic: "主要为官方政策发布及旅游攻略",
      }),
      model: "test-model",
    };
  });
  const v = await generate({ kind: "daily", endDay: yesterday });
  const c = v.content!;
  assert.equal(c.writer, "ai");
  assert.equal(v.aiModel, "test-model");
  assert.deepEqual(c.analysis.map((a) => a.heading), ["珠峰S515省道自驾拦截起诉事件持续传播"], "不存在的 ref 被丢掉");
  assert.equal(c.risks[0]!.body, "珠峰维权事件二次传播风险。");
  assert.match(c.topic!.text, /主要为官方政策发布及旅游攻略。$/);
  assert.ok(!payload.includes("120000"), "传播数字不交给模型（只给条目和等级）");
  setReportAiForTest(async () => {
    throw new Error("模型超时");
  });
  const v2 = await generate({ kind: "daily", endDay: yesterday });
  assert.equal(v2.content!.writer, "rule");
  assert.match(v2.content!.aiError ?? "", /模型超时/);
});

test("周报、月报：区间、表格列、政务舆情、分区域热点", async () => {
  seed([...SAMPLE, { url: "https://wlt.xizang.gov.cn/1", title: "游客注意！林芝一景区暂停营业", day: yesterday, score: 3 }]);
  const w = await generate({ kind: "weekly", endDay: yesterday });
  assert.equal(w.content!.params.startDay, shiftDay(yesterday, -6));
  assert.equal(w.content!.counts.total, 8);
  assert.equal(w.content!.notices[0]?.title, "游客注意！林芝一景区暂停营业", "政务新媒体的闭园通知");
  const wt = reportBlocks(w.content!).flatMap((b) => (b.kind === "table" ? [b.header.join("|")] : []));
  assert.ok(wt.includes("序号|标题|发布时间|互动量|转发量|评论量|舆情概要"));
  const m = await generate({ kind: "monthly", endDay: yesterday });
  assert.equal(m.content!.params.startDay, `${yesterday.slice(0, 8)}01`);
  assert.ok(m.content!.regionHotspots.some((h) => h.region === "日喀则"));
  const titles = reportBlocks(m.content!).flatMap((b) => (b.kind === "p" ? [b.runs.map((r) => r.text).join("")] : []));
  assert.ok(titles.includes("一、分区域负面舆情热点梳理"));
  assert.ok(titles.some((t) => /（\S）日喀则市/.test(t)));
});

test("专报：只统计官方媒体，按媒体 / 平台 / 月份统计，附全部稿件明细（发布媒体、平台、体裁、传播数据、是否重磅）", async () => {
  seed(SAMPLE);
  const v = await generate({ kind: "special", startDay: shiftDay(yesterday, -30), endDay: yesterday, subject: "官方媒体发布西藏文旅" });
  const c = v.content!;
  assert.deepEqual(c.media.map((m) => m.label).sort(), ["中央广播电视总台", "人民日报"]);
  assert.equal(c.counts.total, 2);
  assert.equal(c.rows.length, 2);
  const paper = c.rows.find((r) => r.media === "人民日报")!;
  assert.equal(paper.platform, "paper");
  assert.equal(paper.genre, "消息");
  const douyin = c.rows.find((r) => r.media === "中央广播电视总台")!;
  assert.equal(douyin.heavy, true, "阅读 12.6 万的央视抖音稿件算重磅");
  assert.match(c.lead, /“官方媒体发布西藏文旅”相关舆情有效信息2条/);
  assert.match(c.lead, /全网舆情以正面为主/);
  const blocks = reportBlocks(c);
  const tables = blocks.flatMap((b) => (b.kind === "table" ? [b] : []));
  assert.equal(tables.at(-1)!.header.join("|"), "序号|发布媒体|平台|稿件标题|刊播时间|体裁|内容要点|阅读量|转载（转发）|互动量|重磅");
  assert.equal(tables.at(-1)!.rows.length, 2);
  // 只要重磅
  const h = await generate({ kind: "special", startDay: shiftDay(yesterday, -30), endDay: yesterday, heavyOnly: true, media: ["中央广播电视总台"] });
  assert.equal(h.content!.rows.length, 1);
});

test("七地市每日正负面 Excel、采集结果 Excel 导出", async () => {
  seed(SAMPLE);
  const r = await req(`/api/tibet/region-daily.xlsx?start=${shiftDay(yesterday, -1)}&end=${yesterday}`);
  assert.equal(r.status, 200);
  const sheets = readXlsx(Buffer.from(await r.arrayBuffer()));
  assert.deepEqual(sheets.map((s) => s.name), ["每日汇总", "平台分布", "正负面明细"]);
  const summary = sheets[0]!.rows.slice(2);
  assert.equal(summary.length, 2 * 8, "两天 × （七地市 + 全域）");
  const rkz = summary.find((row) => row[0] === yesterday && row[1] === "日喀则市")!;
  assert.deepEqual(rkz.slice(2, 6), ["1", "0", "1", "0"]);
  const detail = sheets[2]!.rows.slice(1);
  assert.ok(detail.some((row) => row[5] === "自驾珠峰遭拦，游客告景区要路权" && row[8] === "120000" && row[15] === "https://weibo.com/1/a"));
  const x = await req("/api/mentions/export.xlsx?days=30");
  const rows = readXlsx(Buffer.from(await x.arrayBuffer()))[0]!.rows;
  assert.ok(rows[1]!.includes("城市（地市）") && rows[1]!.includes("采集时间") && rows[1]!.includes("命中关键词") && rows[1]!.includes("正文"));
  assert.equal(rows.length, 2 + 7);
});

test("导入数据：认表头、数字写法、时间、情感；选了项目的直接收录并采用表里的情感", async () => {
  const p = createProject(validateProjectInput({ name: "西藏文旅", keywords: ["不会命中的词"] }));
  const file = writeXlsx([
    {
      name: "导出",
      columns: [{ header: "标题" }, { header: "原文链接" }, { header: "发布时间" }, { header: "来源" }, { header: "作者" }, { header: "媒体类型" }, { header: "阅读数" }, { header: "转发数" }, { header: "评论数" }, { header: "情感倾向" }],
      rows: [
        ["拉萨布达拉宫冬季免票", "https://weibo.com/2803301701/AbC", "2026-01-05 10:30", "新浪微博", "人民日报", "微博", "1.2万", "300", "45", "正面"],
        ["没有链接的条目", "", "2026/1/6", "", "", "", "", "", "", "中性"],
        ["西藏某景区被投诉", "https://www.douyin.com/video/77", "2026年1月7日", "抖音", "网友", "抖音", "10w+", "", "", "负面"],
      ],
    },
  ]);
  const prev = await req("/api/upload/import-preview?name=导出.xlsx", { method: "POST", body: new Uint8Array(file) });
  const pv = (await prev.json()) as { columns: Record<string, string>; total: number; withSentiment: number };
  assert.equal(pv.columns.views, "阅读数");
  assert.equal(pv.total, 3);
  const r = await req(`/api/upload/import?name=导出.xlsx&projectId=${p.id}`, { method: "POST", body: new Uint8Array(file) });
  const res = (await r.json()) as { inserted: number; matched: number; withoutUrl: number; sentimentApplied: number };
  assert.deepEqual([res.inserted, res.matched, res.withoutUrl, res.sentimentApplied], [2, 2, 1, 2]);
  const m = get<{ sentiment: number; ai_status: string; metrics: string; media: string; published_at: string }>(
    "SELECT m.sentiment, m.ai_status, i.metrics, i.media, i.published_at FROM mentions m JOIN items i ON i.id = m.item_id WHERE i.url = ?",
    "https://weibo.com/2803301701/AbC",
  )!;
  assert.equal(m.sentiment, 5);
  assert.equal(m.ai_status, "done");
  assert.deepEqual(JSON.parse(m.metrics), { views: 12000, shares: 300, comments: 45 });
  assert.equal(m.media, "人民日报");
  assert.equal(m.published_at, "2026-01-05T02:30:00.000Z");
  assert.equal(parseImportTime("45000"), new Date(Date.UTC(2023, 2, 15) - 8 * 3_600_000).toISOString(), "Excel 日期序列号按北京时间");
  // CSV（GBK 编码、带引号和换行）
  const csv = Buffer.from(new TextEncoder().encode('标题,链接,发布时间\n"林芝""桃花""节",https://a.com/1,2026-03-01\n'));
  assert.deepEqual(parseCsv(csv)[1], ['林芝"桃花"节', "https://a.com/1", "2026-03-01"]);
  assert.equal(parseImportFile(csv, "a.csv").items[0]!.title, '林芝"桃花"节');
  assert.throws(() => parseImportFile(Buffer.from("x,y\n1,2"), "a.csv"), /表头/);
});

test("数字报：版面、稿件页解析", () => {
  const layout = `<a href="node_01.html">01版：要闻</a><a href="node_02.html">02版：要闻</a><a href="node_02.html">下一版</a>
    <a href="../../../content/202612/09/content_1.html">走！现在去林芝</a><a href="http://other.com/x">广告</a>`;
  const l = parsePaperLayout(layout, "http://paper.people.com.cn/rmrb/pc/layout/202612/09/node_01.html");
  assert.deepEqual(l.pages.map((p) => p.name), ["01版：要闻", "02版：要闻"]);
  assert.equal(l.pageName, "01版：要闻");
  assert.deepEqual(l.articles, [{ url: "http://paper.people.com.cn/rmrb/pc/content/202612/09/content_1.html", title: "走！现在去林芝" }]);
  assert.equal(normalizeSection("第1版 要闻"), "01版：要闻");
  const art = parsePaperArticle(`<div class="article"><h3>引题</h3><h1>走！现在去林芝</h1><h2>副题</h2><div id="ozoom"><p><img data-original-title="说明</p>文字"></p><p>　　本报记者　张三　李四</p><p>　　林芝冬日暖阳……</p></div></div>`);
  assert.equal(art?.title, "走！现在去林芝");
  assert.equal(art?.kicker, "引题");
  assert.equal(art?.byline, "本报记者 张三 李四");
  assert.match(art?.content ?? "", /林芝冬日暖阳/);
  assert.ok(!(art?.content ?? "").includes("说明"), "图片说明属性里的文字不进正文");
  const ce = parsePaperArticle(`<div class="detail-title"><h2>经济日报的标题</h2></div><founder-content><p>正文一</p><p>正文二</p></founder-content>`);
  assert.equal(ce?.title, "经济日报的标题");
  assert.equal(ce?.content, "正文一\n正文二");
});

test("补采历史：逐天推进、进度、入库匹配；月份切片", async () => {
  createProject(validateProjectInput({ name: "西藏文旅", keywords: ["西藏", "林芝"] }));
  const days: string[] = [];
  setBackfillFetchersForTest({
    paperDay: async (_http, cfg, day) => {
      days.push(day);
      return {
        pages: 20,
        articles: 100,
        items: day.endsWith("02") ? [{ url: `http://paper.people.com.cn/rmrb/pc/content/${day}.html`, title: "西藏林芝冬游", platform: "paper", siteName: cfg.paperName, section: "01版：要闻", publishedAt: at(day, "06:00") }] : [],
      };
    },
  });
  const job = createBackfill("paper-rmrb", "2026-01-01", "2026-01-03");
  assert.equal(job.total, 3);
  await backfillsIdle();
  assert.deepEqual(days, ["2026-01-01", "2026-01-02", "2026-01-03"]);
  const done = (await json<{ status: string; done: number; inserted: number; matched: number }[]>("/api/backfills"))[0]!;
  assert.deepEqual([done.status, done.done, done.inserted, done.matched], ["done", 3, 1, 1]);
  assert.throws(() => createBackfill("so360", "2026-01-01", "2026-01-02"), /只有数字报/);
  assert.deepEqual(monthWindows("2026-01-15", "2026-03-02"), [
    { start: "2026-01-15", end: "2026-01-31" },
    { start: "2026-02-01", end: "2026-02-28" },
    { start: "2026-03-01", end: "2026-03-02" },
  ]);
});

test("定时生成：到点生成前一天的日报，只生成一次；周报按设定的星期几", async () => {
  seed(SAMPLE);
  updateTibetSettings({ report: { schedule: { daily: true, weekly: true, monthly: false, hour: 8, weekday: 4 } } });
  // 2026-12-10 是周四：北京时间 07:59 不生成，08:00 生成日报和周报
  reportTick(new Date("2026-12-09T23:59:00Z"));
  assert.equal(get<{ n: number }>("SELECT COUNT(*) AS n FROM reports")!.n, 0);
  reportTick(new Date("2026-12-10T00:00:30Z"));
  reportTick(new Date("2026-12-10T00:01:00Z"));
  await reportQueueIdle();
  const rows = (await json<{ items: ReportView[] }>("/api/reports")).items;
  assert.deepEqual(rows.map((r) => [r.kind, r.endDay]).sort(), [["daily", "2026-12-09"], ["weekly", "2026-12-09"]]);
});

test("还没研判的单列「待研判」，不当成中性；多数没研判时不下情感结论", async () => {
  seed(SAMPLE);
  run("UPDATE mentions SET ai_status = 'pending', sentiment = NULL");
  const v = await generate({ kind: "special", startDay: shiftDay(yesterday, -30), endDay: yesterday });
  assert.match(v.content!.lead, /中性舆情0条（占比0\.00%）、负面舆情0条（占比0\.00%）、待研判2条（占比100\.00%）/);
  assert.match(v.content!.lead, /多数信息尚待 AI 研判/);
  assert.ok(!/以正面为主/.test(v.content!.lead));
});

/* ------------------------------------------------------------------ *
 * 报告管理：查询、修改、批量删除、批量下载
 * ------------------------------------------------------------------ */

type ListResp = { items: ReportView[]; total: number };
const put = (path: string, body: unknown) => req(path, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

test("报告列表：按类型、状态、标题关键词、期号、统计日期筛选", async () => {
  seed(SAMPLE);
  updateTibetSettings({ report: { issueNext: { daily: 10, weekly: 3 } } });
  const d1 = await generate({ kind: "daily", endDay: yesterday });
  const d2 = await generate({ kind: "daily", endDay: shiftDay(yesterday, -1) });
  const w = await generate({ kind: "weekly", endDay: yesterday });
  run("UPDATE reports SET status = 'failed', content = NULL WHERE id = ?", d2.id);
  const ids = async (query: string) => (await json<ListResp>(`/api/reports${query}`)).items.map((r) => r.id);
  const enc = encodeURIComponent;
  assert.deepEqual(await ids(""), [w.id, d2.id, d1.id]);
  assert.deepEqual(await ids("?kind=daily"), [d2.id, d1.id]);
  assert.deepEqual(await ids("?status=failed"), [d2.id]);
  assert.deepEqual(await ids("?status=ready&kind=daily"), [d1.id]);
  assert.deepEqual(await ids(`?q=${enc("周报")}`), [w.id]);
  assert.deepEqual(await ids(`?q=${enc("第11期")}`), [d2.id]);
  run("UPDATE reports SET title = '改过名字的日报' WHERE id = ?", d2.id);
  assert.deepEqual(await ids(`?q=${enc("第11期")}`), [d2.id], "标题里没有期号了，按期号照样找得到");
  assert.deepEqual(await ids(`?q=${enc("名字")}`), [d2.id]);
  assert.deepEqual(await ids(`?q=${enc("%")}`), [], "通配符按字面匹配");
  // 统计区间和 [from, to] 有交集：周报覆盖前 7 天
  assert.deepEqual(await ids(`?from=${yesterday}&to=${yesterday}`), [w.id, d1.id]);
  assert.deepEqual(await ids(`?to=${shiftDay(yesterday, -1)}`), [w.id, d2.id]);
  assert.deepEqual(await ids(`?from=${today}`), []);
  const page = await json<ListResp>("/api/reports?pageSize=2&page=2");
  assert.deepEqual([page.total, page.items.map((r) => r.id)], [3, [d1.id]]);
});

test("修改报告：报告信息和各段文字可改，表格只能删条、改概要；Word 跟着变；重新生成清掉修改", async () => {
  seed(SAMPLE);
  const v = await generate({ kind: "daily", endDay: yesterday });
  const c = v.content!;
  assert.ok(c.negatives.length >= 2);
  assert.equal(v.editedAt, null);
  const keep = c.negatives.slice(1).map((r) => ({ mentionId: r.mentionId, summary: r.summary }));
  keep[0]!.summary = "人工改写的概要";
  let r = await put(`/api/reports/${v.id}`, {
    lead: "人工改写的导语。",
    analysis: [{ heading: "人工小标题", body: "人工分析正文" }, { heading: " ", body: "" }],
    risks: [{ heading: "短期风险", body: "人工研判" }],
    negatives: keep,
    org: "西藏自治区文化和旅游厅",
    recipients: "厅领导",
    issueDay: "2026-12-12",
    issueNo: 200,
  });
  assert.equal(r.status, 200, await r.clone().text());
  const e = (await r.json()) as ReportView;
  assert.equal(e.issueNo, 200);
  assert.match(e.title, /（第200期）/, "自动生成的标题跟着期号改");
  assert.ok(e.editedAt);
  const ec = e.content!;
  assert.equal(ec.lead, "人工改写的导语。");
  assert.deepEqual(ec.analysis, [{ heading: "人工小标题", body: "人工分析正文" }], "空的一节去掉");
  assert.equal(ec.negatives.length, c.negatives.length - 1);
  assert.equal(ec.negatives[0]!.summary, "人工改写的概要");
  assert.deepEqual([ec.negatives[0]!.url, ec.negatives[0]!.spread], [c.negatives[1]!.url, c.negatives[1]!.spread], "原文链接和数字不变");
  assert.deepEqual(ec.positives, c.positives, "没传的表格不动");
  assert.deepEqual(ec.counts, c.counts, "统计数字不能改");
  assert.equal((await json<ListResp>("/api/reports")).items[0]!.editedAt, e.editedAt, "列表里能看出改过");

  const d = await req(`/api/reports/${v.id}/export.docx`);
  assert.match(decodeURIComponent(d.headers.get("content-disposition") ?? ""), /日报第200期/);
  const text = docxParagraphs(readZip(Buffer.from(await d.arrayBuffer()))).join("\n");
  for (const s of ["人工改写的导语。", "人工小标题", "人工分析正文", "人工研判", "人工改写的概要", "（第200期）", "报送：厅领导", "西藏自治区文化和旅游厅", "2026年12月12日"]) {
    assert.ok(text.includes(s), `Word 里应有「${s}」`);
  }
  assert.ok(!text.includes(c.negatives[0]!.title), "删掉的那条不在 Word 里");

  // 网页表单整份提交：标题原样传回也算没改，照样跟着期号变
  r = await put(`/api/reports/${v.id}`, { title: e.title, issueNo: 199 });
  assert.match(((await r.json()) as ReportView).title, /（第199期）/);
  // 自己起的标题不跟着期号变
  r = await put(`/api/reports/${v.id}`, { title: "国庆假期日报" });
  assert.equal(((await r.json()) as ReportView).title, "国庆假期日报");
  r = await put(`/api/reports/${v.id}`, { issueNo: 201 });
  assert.deepEqual([((await r.clone().json()) as ReportView).title, ((await r.json()) as ReportView).issueNo], ["国庆假期日报", 201]);

  // 不能新增条目、格式不对的报错；不存在 404；没生成好 409
  r = await put(`/api/reports/${v.id}`, { negatives: [...keep, { mentionId: 999_999, summary: "编的" }] });
  assert.equal(r.status, 400);
  assert.match(((await r.json()) as { error: string }).error, /不能新增/);
  for (const bad of [{ issueNo: 0 }, { issueDay: "2026/12/1" }, { title: " " }, { lead: "长".repeat(6001) }, { analysis: "不是数组" }]) {
    assert.equal((await put(`/api/reports/${v.id}`, bad)).status, 400, JSON.stringify(bad).slice(0, 40));
  }
  assert.equal((await put("/api/reports/99999", { lead: "x" })).status, 404);
  for (const [status, msg] of [["generating", /正在生成/], ["failed", /没有生成成功/]] as const) {
    run("UPDATE reports SET status = ? WHERE id = ?", status, v.id);
    r = await put(`/api/reports/${v.id}`, { lead: "x" });
    assert.equal(r.status, 409, status);
    assert.match(((await r.json()) as { error: string }).error, msg);
  }
  run("UPDATE reports SET status = 'ready' WHERE id = ?", v.id);

  // 重新生成：整份重写，手工修改清掉，期号和标题保留
  assert.equal((await post(`/api/reports/${v.id}/regenerate`, {})).status, 200);
  await reportQueueIdle();
  const g = await json<ReportView>(`/api/reports/${v.id}`);
  assert.equal(g.editedAt, null);
  assert.match(g.content!.lead, /捕获西藏文旅相关有效信息6条/);
  assert.equal(g.content!.negatives.length, c.negatives.length);
  assert.deepEqual([g.issueNo, g.content!.issueNo, g.title], [201, 201, "国庆假期日报"]);
});

test("批量下载：选中的报告打成 ZIP（同名加序号，没生成好的跳过）；批量删除", async () => {
  seed(SAMPLE);
  const a = await generate({ kind: "daily", endDay: yesterday, issueNo: 7 });
  const b = await generate({ kind: "daily", endDay: yesterday, issueNo: 7 });
  const f = await generate({ kind: "weekly", endDay: yesterday });
  run("UPDATE reports SET status = 'failed' WHERE id = ?", f.id);
  let r = await req(`/api/reports/export.zip?ids=${a.id},${b.id},${f.id},99999&formats=docx,xlsx`);
  assert.equal(r.status, 200, await r.clone().text());
  assert.equal(r.headers.get("content-type"), "application/zip");
  assert.deepEqual([r.headers.get("x-report-count"), r.headers.get("x-report-skipped")], ["2", "2"]);
  assert.match(decodeURIComponent(r.headers.get("content-disposition") ?? ""), /西藏文旅舆情报告（2份）.*\.zip/);
  const files = readZip(Buffer.from(await r.arrayBuffer()));
  const name = `西藏文旅舆情监测日报第7期（${yesterday}）`;
  assert.deepEqual([...files.keys()].sort(), [`${name}.docx`, `${name}.xlsx`, `${name}（2）.docx`, `${name}（2）.xlsx`].sort());
  assert.ok(docxParagraphs(readZip(files.get(`${name}.docx`)!)).join("\n").includes("（第7期）"));
  assert.equal(readXlsx(files.get(`${name}（2）.xlsx`)!)[0]!.name, "舆情明细");
  r = await req(`/api/reports/export.zip?ids=${a.id}`);
  assert.deepEqual([...readZip(Buffer.from(await r.arrayBuffer())).keys()], [`${name}.docx`], "默认只要 Word");
  assert.equal((await req(`/api/reports/export.zip?ids=${f.id}`)).status, 404, "选中的都没生成好");
  assert.equal((await req("/api/reports/export.zip?ids=")).status, 400);
  assert.equal((await req(`/api/reports/export.zip?ids=${a.id}&formats=pdf`)).status, 400);

  r = await post("/api/reports/batch-delete", { ids: [a.id, f.id, a.id] });
  assert.deepEqual(await r.json(), { deleted: 2 });
  assert.deepEqual((await json<ListResp>("/api/reports")).items.map((x) => x.id), [b.id]);
  assert.equal((await post("/api/reports/batch-delete", { ids: "1" })).status, 400);
});
