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
  assert.throws(() => cleanWordList(Array.from({ length: 60 }, (_, i) => `词${i}`), "主体词"), /最多/);
});
