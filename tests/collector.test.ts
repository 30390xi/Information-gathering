import "./setup.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
// @ts-expect-error 纯 JS 脚本，没有类型声明
import { parseCount, __test } from "../scripts/local-collector.mjs";

const { awemesFromJson, mapNote, firstSentence } = __test as {
  awemesFromJson: (j: unknown) => { url: string; title: string; author: string | null; publishedAt: string | null; metrics: Record<string, number | undefined> }[];
  mapNote: (n: unknown) => { url: string; title: string; metrics: Record<string, number | undefined> } | null;
  firstSentence: (t: string) => string;
};

test("互动数解析：1.2万、10w+、纯数字", () => {
  assert.equal(parseCount("1.2万"), 12000);
  assert.equal(parseCount("10w+"), 100000);
  assert.equal(parseCount("3456"), 3456);
  assert.equal(parseCount(""), undefined);
  assert.equal(parseCount("赞"), undefined);
});

test("抖音搜索结果映射：视频链接、首句作标题、发布时间、互动量", () => {
  const items = awemesFromJson({
    data: [
      { aweme_info: { aweme_id: "7300000000000000001", desc: "九寨沟排队三小时！！太离谱了 #九寨沟", create_time: 1764900000, author: { nickname: "游客小王" }, statistics: { digg_count: 1520, comment_count: 88, share_count: 12 } } },
      { type: 999 },
    ],
  });
  assert.equal(items.length, 1);
  assert.equal(items[0]!.url, "https://www.douyin.com/video/7300000000000000001");
  assert.equal(items[0]!.title, "九寨沟排队三小时");
  assert.equal(items[0]!.author, "游客小王");
  assert.equal(items[0]!.metrics.likes, 1520);
  assert.ok(items[0]!.publishedAt);
  assert.equal(awemesFromJson({ aweme_list: [{ aweme_id: "1", desc: "短" }] })[0]!.title, "短");
});

test("小红书笔记映射：保留 xsec_token 才能打开，点赞数解析", () => {
  const n = mapNote({ id: "abc123", xsec_token: "TOKEN=", model_type: "note", note_card: { display_title: "九寨沟避坑指南", user: { nickname: "旅行博主" }, interact_info: { liked_count: "2.3万" } } });
  assert.equal(n?.url, "https://www.xiaohongshu.com/explore/abc123?xsec_token=TOKEN%3D&xsec_source=pc_search");
  assert.equal(n?.metrics.likes, 23000);
  assert.equal(mapNote({ id: "x" }), null);
  assert.equal(firstSentence("第一句话很长很长。第二句"), "第一句话很长很长");
});
