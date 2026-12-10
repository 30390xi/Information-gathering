import "./setup.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { cleanWordList, compileRule, matchRule, parseEntry, queriesFromKeywords } from "../src/server/collect/matcher.ts";

const rule = (keywords: string[], mustWords: string[] = [], excludeWords: string[] = []) => compileRule({ keywords, mustWords, excludeWords });

test("主体词任一命中即可，+ 表示同时出现（可以分布在不同字段）", () => {
  const r = rule(["九寨沟", "黄龙+门票"]);
  assert.deepEqual(matchRule(r, { title: "九寨沟冬季开放时间公布" })?.terms, ["九寨沟"]);
  assert.equal(matchRule(r, { title: "黄龙景区今日客流" }), null);
  assert.deepEqual(matchRule(r, { title: "黄龙景区", summary: "门票半价" })?.terms, ["黄龙+门票"]);
});

test("限定词：设置后还必须命中其中一项", () => {
  const r = rule(["黄龙"], ["松潘", "景区"]);
  assert.equal(matchRule(r, { title: "杭州黄龙体育中心演唱会" }), null);
  assert.ok(matchRule(r, { title: "黄龙景区五彩池结冰" }));
  assert.ok(matchRule(r, { title: "黄龙迎来初雪", content: "松潘县黄龙……" }));
});

test("排除词命中任一就不收录，信任模式也不例外", () => {
  // 标题里「聊城版」和「九寨沟」之间隔着引号，所以排除词要用 + 写成「同时出现」
  const r = rule(["九寨沟"], [], ["聊城版+九寨沟", "招聘"]);
  assert.equal(matchRule(r, { title: "聊城版“九寨沟”打卡地" }), null);
  assert.ok(matchRule(rule(["九寨沟"], [], ["聊城版九寨沟"]), { title: "聊城版“九寨沟”打卡地" }), "不用 + 时是连续子串匹配");
  assert.equal(matchRule(r, { title: "某视频", summary: "招聘导游" }, "九寨沟"), null);
});

test("信任模式：自己搜到的内容没写出主体词也先收进来", () => {
  const r = rule(["九寨沟"]);
  assert.equal(matchRule(r, { title: "这个水太蓝了！" }), null);
  assert.deepEqual(matchRule(r, { title: "这个水太蓝了！" }, "九寨沟"), { terms: ["九寨沟"], trusted: true });
});

test("繁简、全半角、大小写互通；英文按整词匹配", () => {
  const r = rule(["九寨沟", "AI"]);
  assert.ok(matchRule(r, { title: "九寨溝秋色" }));
  assert.ok(matchRule(r, { title: "景区上线ＡＩ导览" }));
  assert.equal(matchRule(rule(["ai"]), { title: "Tourists said it was crowded" }), null);
});

test("搜索词由主体词生成，+ 换成空格", () => {
  assert.deepEqual(queriesFromKeywords(["九寨沟", "黄龙+门票", "九寨沟"]), ["九寨沟", "黄龙 门票"]);
  assert.equal(parseEntry("  "), null);
});

test("词表清洗：支持换行/逗号分隔，去重，超长报错", () => {
  assert.deepEqual(cleanWordList("九寨沟\n九寨沟景区，九寨沟", "主体词"), ["九寨沟", "九寨沟景区"]);
  assert.throws(() => cleanWordList(["x".repeat(70)], "主体词"), /太长/);
  // 关键词库导入的项目有上千个词：上限 3000
  assert.equal(cleanWordList(Array.from({ length: 1200 }, (_, i) => `词${i}`), "主体词").length, 1200);
  assert.throws(() => cleanWordList(Array.from({ length: 3001 }, (_, i) => `词${i}`), "主体词"), /最多/);
  // 规则串检查语法、放宽长度；一行一条，规则里的逗号不拆
  assert.deepEqual(cleanWordList("西藏 && (景区 || 景点)\n拉萨，林芝", "主体词"), ["西藏 && (景区 || 景点)", "拉萨", "林芝"]);
  assert.throws(() => cleanWordList(["西藏 && (景区 || 景点"], "主体词"), /括号/);
});

test("规则串：&& 并且、|| 或者、-() 不含、括号分组，没写运算符的按并且", () => {
  const r = rule(["西藏 && (景区 || 景点)", "318 国道 && (西藏 || 川藏)"], [], ["西藏 && (招标 || 中标) -(旅游 || 文旅 || 景区 || 文化)", "(阿里 && (巴巴 || 云))"]);
  assert.deepEqual(matchRule(r, { title: "西藏多个景区冬季免票" })?.terms, ["西藏 && (景区 || 景点)"]);
  assert.equal(matchRule(r, { title: "西藏某县公路工程中标公告" }), null, "没有命中主体词");
  assert.ok(matchRule(r, { title: "西藏景区提升工程中标公告" }), "排除规则里「不含景区」不成立，所以不排除");
  assert.equal(matchRule(rule(["西藏"], [], ["西藏 && (招标 || 中标) -(旅游 || 文旅)"]), { title: "西藏电网工程招标" }), null);
  assert.ok(matchRule(r, { title: "自驾318国道进藏", summary: "川藏线风景" }), "空格隔开的词要同时出现，可以连写");
  assert.equal(matchRule(r, { title: "西藏景点", content: "阿里巴巴和阿里云" }), null, "排除规则命中");
  // 中文括号、全角运算符
  assert.ok(matchRule(rule(["西藏 ＆＆ （景区 ｜｜ 景点）"]), { title: "西藏景点推荐" }));
});

test("规则串生成搜索词、高亮词", () => {
  assert.deepEqual(queriesFromKeywords(["西藏 && (景区 || 景点) -(招聘)"]), ["西藏 景区", "西藏 景点"]);
  assert.deepEqual(parseEntry("西藏 && (景区 || 景点) -(招聘)")?.terms.map((t) => t.raw), ["西藏", "景区", "景点"]);
});

test("上千个词也只扫描一遍（自动机）", () => {
  const words = Array.from({ length: 2000 }, (_, i) => `测试词${i}号`);
  const r = rule([...words, "布达拉宫"]);
  const t0 = performance.now();
  for (let i = 0; i < 200; i += 1) matchRule(r, { title: "布达拉宫冬季参观", content: "正文".repeat(5000) });
  assert.ok(performance.now() - t0 < 2000, "200 条长文 2 秒内匹配完");
  assert.deepEqual(matchRule(r, { title: "游览布达拉宫" })?.terms, ["布达拉宫"]);
});

test("超长组合规则串命中时，terms 只记录文内实际出现的具体词组合", () => {
  const regions = ["西藏", "拉萨", "林芝", "日喀则", "阿里", "那曲", "山南", "昌都", "雪域高原", "青藏高原"];
  const topics = ["旅游", "文旅", "景区", "避雷", "堵车", "票价过高", "高反", "民宿"];
  const hugeExpr = `(${regions.join(" || ")}) && (${topics.join(" || ")})`;
  const r = rule(["西藏旅游", hugeExpr]);
  assert.deepEqual(matchRule(r, { title: "去西藏旅游会不会想起这些糟心事情" })?.terms, ["西藏旅游", "西藏+旅游"]);
  assert.deepEqual(matchRule(r, { title: "林芝一处民宿体验记录，景区人不多" })?.terms, ["林芝+景区", "林芝+民宿"]);
});
