import { freshDb } from "./setup.ts";
import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { get, run } from "../src/server/db.ts";
import { detectRegions } from "../src/server/tibet/regions.ts";
import { DEFAULT_MEDIA, matchMedia } from "../src/server/tibet/media.ts";
import { genreOf } from "../src/server/tibet/genre.ts";
import { DEFAULT_RULES, fmtCount, isHeavy, opinionLevel, spreadOf } from "../src/server/tibet/metrics.ts";
import { buildProjectRules, mergeLibrary, parseKeywordFile } from "../src/server/tibet/keywords.ts";
import { getKeywordLibrary, getTibetSettings, saveKeywordLibrary, takeIssueNo, tagsVersion, updateTibetSettings } from "../src/server/tibet/settings.ts";
import { patchItemTags, tagPending } from "../src/server/tibet/enrich.ts";
import { writeXlsx } from "../src/server/lib/xlsx.ts";
import { createProject, validateProjectInput } from "../src/server/collect/projects.ts";
import { ingestItems } from "../src/server/collect/runner.ts";
import { listMentions } from "../src/server/queries.ts";
import { compileRule, matchRule } from "../src/server/collect/matcher.ts";
import type { Spread } from "../src/shared/types.ts";

beforeEach(() => freshDb());

test("地市：县区、景区、别称归到地市；长词优先；多地市取主次；只说西藏算全域", () => {
  assert.equal(detectRegions({ title: "游客在纳木错圣象天门遇到牦牛" }).region, "那曲", "纳木错圣象天门整体算那曲");
  assert.equal(detectRegions({ title: "纳木错冬季开放" }).region, "拉萨");
  assert.equal(detectRegions({ title: "自驾珠峰遭拦，游客告景区要路权" }).region, "日喀则");
  assert.equal(detectRegions({ title: "今天在卡久寺 人熊同框啦" }).region, "山南");
  assert.equal(detectRegions({ title: "冬游西藏政策发布" }).region, "全域");
  assert.equal(detectRegions({ title: "九寨沟秋色" }).region, null);
  assert.deepEqual(detectRegions({ title: "林芝桃花节", content: "从拉萨出发，途经林芝" }).regions, ["拉萨", "林芝"]);
  assert.equal(detectRegions({ title: "林芝桃花节开幕", content: "从拉萨出发" }).region, "林芝", "标题权重高");
  const multi = detectRegions({ title: "西藏大环线", content: "拉萨、日喀则、阿里地区、林芝、山南一路走" });
  assert.equal(multi.region, "全域", "涉及多个地市、没有主次时算全域");
  // 「阿里」：阿里巴巴、外国人名不算；同时提到西藏才算
  assert.equal(detectRegions({ title: "阿里巴巴发布财报" }).region, null);
  assert.equal(detectRegions({ title: "部长穆罕默德·阿里·帕特表示" }).region, null);
  assert.equal(detectRegions({ title: "冬天别来阿里了，一点不好玩", content: "西藏的冬天" }).region, "阿里");
  // 常见词里藏着的短地名不误判
  assert.equal(detectRegions({ title: "请提前预定日期", content: "错那么多题" }).region, null);
  // 自定义地市词
  assert.equal(detectRegions({ title: "某某村民宿开业" }, { 林芝: ["某某村"] }).region, "林芝");
});

test("官方媒体：按域名、账号名、名称前缀识别；最具体的域名优先", () => {
  assert.equal(matchMedia({ url: "http://paper.people.com.cn/rmrb/pc/content/1.html" }, DEFAULT_MEDIA)?.name, "人民日报");
  assert.equal(matchMedia({ url: "https://weibo.com/123/abc", author: "央视新闻" }, DEFAULT_MEDIA)?.name, "中央广播电视总台");
  assert.equal(matchMedia({ url: "https://www.douyin.com/video/1", author: "@新华社" }, DEFAULT_MEDIA)?.name, "新华社");
  assert.equal(matchMedia({ url: "https://weibo.com/1/x", author: "人民日报海外版" }, DEFAULT_MEDIA)?.name, "人民日报");
  assert.equal(matchMedia({ url: "https://wlt.xizang.gov.cn/a.html" }, DEFAULT_MEDIA)?.name, "西藏文旅");
  assert.equal(matchMedia({ url: "https://www.xizang.gov.cn/a.html" }, DEFAULT_MEDIA)?.name, "西藏发布");
  assert.equal(matchMedia({ url: "https://www.xzxw.com/a.html" }, DEFAULT_MEDIA)?.level, "regional");
  assert.equal(matchMedia({ url: "https://weibo.com/1/x", author: "旅行博主小王" }, DEFAULT_MEDIA), null);
});

test("体裁：平台、版面、标题写法", () => {
  assert.equal(genreOf({ platform: "douyin", title: "冬游林芝" }), "短视频");
  assert.equal(genreOf({ platform: "weibo", title: "#拉萨# 今日天气" }), "图文");
  assert.equal(genreOf({ platform: "paper", title: "爱种菜，种出了什么（暖闻热评）", section: "05版：评论" }), "评论");
  assert.equal(genreOf({ platform: "news", title: "专访西藏自治区文旅厅负责人" }), "访谈");
  assert.equal(genreOf({ platform: "news", title: "走进墨脱：雨林深处的变迁" }), "通讯");
  assert.equal(genreOf({ platform: "news", title: "直播｜雪顿节展佛" }), "直播");
  assert.equal(genreOf({ platform: "paper", title: "西藏旅游收入同比增长", section: "10版：经济" }), "消息");
});

const spread = (p: Partial<Spread>): Spread => ({ reads: 0, likes: 0, comments: 0, shares: 0, collects: 0, interactions: 0, reprints: 0, ...p });

test("传播数据口径、舆情等级、重磅稿件", () => {
  const s = spreadOf({ views: 56000, likes: 3000, comments: 575, shares: 4167 }, 2, DEFAULT_RULES);
  assert.deepEqual(s, { reads: 56000, likes: 3000, comments: 575, shares: 4167, collects: 0, interactions: 7742, reprints: 2 });
  assert.equal(spreadOf({ likes: 10, shares: 1 }, 0, { ...DEFAULT_RULES, interactionsIncludeLikes: false }).interactions, 1, "关掉点赞后互动量 = 转发 + 评论 + 收藏");
  assert.equal(opinionLevel("negative", spread({ reads: 120_000 }), "weibo", DEFAULT_RULES), "l1");
  assert.equal(opinionLevel("negative", spread({ shares: 600 }), "douyin", DEFAULT_RULES), "l2");
  assert.equal(opinionLevel("negative", spread({ comments: 3 }), "xhs", DEFAULT_RULES), "l3");
  assert.equal(opinionLevel("negative", spread({}), "complaint", DEFAULT_RULES), "l4");
  assert.equal(opinionLevel("positive", spread({}), "news", DEFAULT_RULES), "positive");
  assert.equal(opinionLevel("neutral", spread({ reads: 1e6 }), "news", DEFAULT_RULES), null);
  const h = (x: Partial<Parameters<typeof isHeavy>[0]>) => isHeavy({ manual: null, media: "人民日报", section: null, title: "标题", spread: spread({}), ...x }, DEFAULT_RULES);
  assert.equal(h({ section: "01版：要闻" }), true, "头版");
  assert.equal(h({ section: "12版：文化" }), false);
  assert.equal(h({ spread: spread({ reads: 532_000 }) }), true, "阅读量达到阈值");
  assert.equal(h({ media: null, spread: spread({ reads: 532_000 }) }), false, "不是官方媒体");
  assert.equal(h({ manual: false, section: "01版：要闻" }), false, "人工标注优先");
  assert.equal(fmtCount(126_000), "12.6万");
  assert.equal(fmtCount(10_000), "1.0万");
  assert.equal(fmtCount(3227), "3227");
});

function keywordWorkbook(): Buffer {
  return writeXlsx([
    { name: "总览", columns: [{ header: "类别" }], rows: [["说明"]] },
    { name: "01主体名称词", columns: [{ header: "序号" }, { header: "组别" }, { header: "关键词 / 账号" }, { header: "类型" }], rows: [[1, "行政部门", "拉萨市文化和旅游局", "地市文旅局"], [2, "重点账号", "@央视新闻", "央媒"]] },
    { name: "02主体组合词", columns: [{ header: "序号" }, { header: "组合模板（母体词 + 限定词）" }, { header: "用途" }], rows: [[1, "西藏 && (景区 || 景点)", "景区动态"]] },
    { name: "03产品景区线路词", columns: [{ header: "序号" }, { header: "子类" }, { header: "关键词" }, { header: "所在地市 / 说明" }], rows: [[1, "4A", "某某秘境", "林芝市"], [2, "通类", "冰川", "通用表述"]] },
    { name: "05风险主题词", columns: [{ header: "序号" }, { header: "风险子类" }, { header: "关键词" }, { header: "风险指向" }, { header: "优先级" }], rows: [[1, "市场秩序", "宰客", "价格欺诈", "最高"], [2, "涉外敏感", "敏感测试词", "x", "内部专用"]] },
    { name: "06区域语言变体词", columns: [{ header: "序号" }, { header: "子类" }, { header: "关键词" }, { header: "说明" }], rows: [[1, "行政区划", "西藏", "通用简称"], [2, "行政区划", "拉萨", "首府"]] },
    { name: "07排除词消歧词", columns: [{ header: "序号" }, { header: "排除规则（以 - 语法拼接在规则末尾）" }, { header: "排除理由" }], rows: [[1, "藏獒", "犬类"], [2, "-(@帐户名)", "占位"], [3, "西藏 && (招标 || 中标) -(旅游 || 文旅)", "招标"]] },
    { name: "10日常监测词", columns: [{ header: "序号" }, { header: "类别" }, { header: "关键词串（中性及正面内容基础监测）" }], rows: [[1, "旅游行为类", "西藏旅游、西藏攻略"]] },
  ]);
}

test("关键词库：导入 Excel、按用途分类、生成项目规则", () => {
  const cats = parseKeywordFile(keywordWorkbook(), "词库.xlsx");
  const role = Object.fromEntries(cats.map((c) => [c.name, c.role]));
  assert.deepEqual(role, { 主体名称词: "subject", 主体组合词: "combo", 产品景区线路词: "scenic", 风险主题词: "risk", 区域语言变体词: "region", 排除词消歧词: "exclude", 日常监测词: "topic" });
  const scenic = cats.find((c) => c.role === "scenic")!;
  assert.equal(scenic.terms[0]!.region, "林芝", "说明里的地市");
  const exclude = cats.find((c) => c.role === "exclude")!;
  assert.deepEqual(exclude.terms.map((t) => t.term), ["藏獒", "西藏 && (招标 || 中标) -(旅游 || 文旅)"], "占位行跳过");
  assert.deepEqual(cats.find((c) => c.role === "topic")!.terms.map((t) => t.term), ["西藏旅游", "西藏攻略"], "关键词串拆开");
  assert.equal(cats.find((c) => c.role === "subject")!.terms[1]!.term, "央视新闻", "账号去掉 @");

  const lib = mergeLibrary(getKeywordLibrary(), cats, "replace", "词库");
  const rules = buildProjectRules(lib);
  // 自带地名的词命中即收录；通用词和区域词组合；内部专用的词默认不进规则
  assert.ok(rules.keywords.includes("拉萨市文化和旅游局"));
  assert.ok(rules.keywords.includes("某某秘境"), "标了地市的景区词命中即收录");
  assert.ok(rules.keywords.includes("西藏 && (景区 || 景点)"));
  assert.ok(rules.keywords.some((k) => k.startsWith("(西藏 || 拉萨) && (") && k.includes("冰川") && k.includes("宰客")));
  assert.ok(!rules.keywords.some((k) => k.includes("敏感测试词")));
  assert.ok(buildProjectRules(lib, { includeInternal: true }).keywords.some((k) => k.includes("敏感测试词")));
  assert.deepEqual(rules.excludeWords, ["藏獒", "西藏 && (招标 || 中标) -(旅游 || 文旅)"]);
  const r = compileRule(rules);
  assert.ok(matchRule(r, { title: "西藏冰川旅游火了" }));
  assert.equal(matchRule(r, { title: "南极冰川融化" }), null, "通用词要和区域词同时出现");
  assert.ok(matchRule(r, { title: "游客打卡某某秘境" }));
  assert.equal(matchRule(r, { title: "西藏藏獒交易" }), null);
});

test("关键词库：真实的《西藏文旅舆情监测关键词库_v2.xlsx》和《负面舆情关键词.docx》都能导入", { skip: !existsSync("KeyWordsOfPublicOpinion/西藏文旅舆情监测关键词库_v2.xlsx") }, () => {
  const cats = parseKeywordFile(readFileSync("KeyWordsOfPublicOpinion/西藏文旅舆情监测关键词库_v2.xlsx"), "西藏文旅舆情监测关键词库_v2.xlsx");
  assert.equal(cats.length, 10);
  const total = cats.reduce((n, c) => n + c.terms.length, 0);
  assert.ok(total > 900, `词条数 ${total}`);
  const docx = parseKeywordFile(readFileSync("KeyWordsOfPublicOpinion/西藏文旅负面舆情关键词.docx"), "西藏文旅负面舆情关键词.docx", cats.map((c) => c.id));
  assert.ok(docx.some((c) => c.role === "risk" && c.terms.some((t) => t.term === "包车宰客" && t.group === "交通出行类")));
  const lib = mergeLibrary(getKeywordLibrary(), [...cats, ...docx], "replace", "v2");
  const rules = buildProjectRules(lib);
  const r = compileRule(rules);
  assert.ok(matchRule(r, { title: "布达拉宫预约攻略" }));
  assert.ok(matchRule(r, { title: "拉萨旅行团强制购物被查处" }));
  assert.equal(matchRule(r, { title: "阿里巴巴云计算大会在杭州召开" }), null);
});

test("设置：媒体库、地市词修改后标注规则版本加一；期号依次递增", () => {
  const v = tagsVersion();
  updateTibetSettings({ regionTerms: { 林芝: ["某某村"] } });
  assert.equal(tagsVersion(), v + 1);
  updateTibetSettings({ report: { org: "测试厅" } });
  assert.equal(tagsVersion(), v + 1, "报头改了不用重新标注");
  assert.equal(getTibetSettings().report.org, "测试厅");
  updateTibetSettings({ report: { issueNext: { daily: 163 } } });
  assert.equal(takeIssueNo("daily"), 163);
  assert.equal(takeIssueNo("daily"), 164);
  assert.equal(takeIssueNo("daily", 200), 200, "手动指定期号");
  assert.equal(getTibetSettings().report.issueNext.daily, 201);
  assert.throws(() => updateTibetSettings({ media: "x" }), /格式/);
});

test("入库即标注；人工改地市 / 媒体 / 重磅后不被自动标注覆盖；列表按地市、媒体、等级、重磅筛选", () => {
  const p = createProject(validateProjectInput({ name: "西藏文旅", keywords: ["西藏", "拉萨", "林芝"] }));
  ingestItems({
    sourceId: "push",
    projectId: null,
    query: null,
    items: [
      { url: "http://paper.people.com.cn/rmrb/pc/content/202612/09/content_1.html", title: "西藏林芝冬游升温", section: "01版：要闻", publishedAt: new Date().toISOString() },
      { url: "https://weibo.com/1/a", title: "拉萨八廓街游客被宰", author: "网友A", platform: "weibo", metrics: { views: 50_000, shares: 800, comments: 10 }, publishedAt: new Date().toISOString() },
    ],
  });
  ingestItems({ sourceId: "push", projectId: null, query: null, items: [{ url: "https://www.163.com/dy/article/ABC.html", title: "西藏冬游攻略", platform: "news", publishedAt: new Date().toISOString() }] });
  assert.equal(get<{ platform: string }>("SELECT platform FROM items WHERE url LIKE '%163.com/dy%'")?.platform, "selfmedia", "搜索源标成新闻的网易号文章按链接认成自媒体号");
  const rows = listMentions({}, { projectId: p.id }, 1, 10).items;
  const paper = rows.find((m) => m.item.url.includes("people"))!;
  assert.equal(paper.item.platform, "paper", "按链接认出数字报");
  assert.equal(paper.item.tags.media, "人民日报");
  assert.equal(paper.item.tags.region, "林芝");
  assert.equal(paper.item.tags.section, "01版：要闻");
  assert.equal(paper.item.tags.heavy, true, "人民日报头版");
  const wb = rows.find((m) => m.item.platform === "weibo")!;
  assert.equal(wb.item.tags.region, "拉萨");
  assert.equal(wb.item.spread.reads, 50_000);
  // 研判为负面后：Ⅱ级
  run("UPDATE mentions SET ai_status = 'done', relevant = 1, sentiment = 1 WHERE id = ?", wb.id);
  assert.equal(listMentions({ level: "l2" }, { projectId: p.id }, 1, 10).items.map((m) => m.id).join(), String(wb.id));
  assert.equal(listMentions({ level: "l1" }, { projectId: p.id }, 1, 10).total, 0);
  assert.equal(listMentions({ region: "林芝" }, { projectId: p.id }, 1, 10).items[0]?.id, paper.id);
  assert.equal(listMentions({ media: "*" }, { projectId: p.id }, 1, 10).total, 1);
  assert.equal(listMentions({ heavy: true }, { projectId: p.id }, 1, 10).items[0]?.id, paper.id);
  // 人工修改
  patchItemTags(wb.item.id, { region: "日喀则", heavy: true, media: "西藏日报" });
  run("UPDATE items SET tags_v = 0 WHERE id = ?", wb.item.id);
  tagPending();
  const again = listMentions({}, { projectId: p.id }, 1, 10).items.find((m) => m.id === wb.id)!;
  assert.equal(again.item.tags.region, "日喀则");
  assert.equal(again.item.tags.media, "西藏日报");
  assert.equal(again.item.tags.heavy, true);
  assert.deepEqual(again.item.tags.manual.sort(), ["heavy", "media", "region"]);
  patchItemTags(wb.item.id, { region: "auto" });
  assert.equal(get<{ region: string }>("SELECT region FROM items WHERE id = ?", wb.item.id)?.region, "拉萨", "恢复自动标注");
  assert.throws(() => patchItemTags(wb.item.id, { media: "不存在的媒体" }), /媒体库/);
});

test("关键词库里的风险词给内容打风险子类标签", () => {
  saveKeywordLibrary(mergeLibrary(getKeywordLibrary(), parseKeywordFile(keywordWorkbook(), "词库.xlsx"), "replace", "词库"));
  createProject(validateProjectInput({ name: "西藏", keywords: ["西藏"] }));
  ingestItems({ sourceId: "push", projectId: null, query: null, items: [{ url: "https://e.com/1", title: "西藏某景区宰客", publishedAt: new Date().toISOString() }] });
  const m = listMentions({}, {}, 1, 5).items[0]!;
  assert.deepEqual(m.item.tags.riskTags, ["市场秩序"]);
});
