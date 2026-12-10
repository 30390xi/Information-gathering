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
