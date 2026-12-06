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

type Comment = { text: string; likes: number; author: string | null; ip: string | null };
const more = __test as {
  taskOptions: (t: unknown) => { sort: string; within: number; comments: number };
  withinWindow: <T extends { publishedAt?: string | null }>(items: T[], within: number, now?: number) => T[];
  douyinSearchUrl: (q: string, o?: { sort: string; within: number }) => string;
  douyinComments: (j: unknown) => Comment[];
  xhsComments: (j: unknown) => Comment[];
  topComments: (list: Comment[], limit: number) => Comment[];
};

test("采集器：任务里的搜索方式（旧版系统没下发时按默认：最新发布、一周内、不抓评论）", () => {
  assert.deepEqual(more.taskOptions({}), { sort: "latest", within: 7, comments: 0 });
  assert.deepEqual(more.taskOptions({ options: { sort: "general", within: 1, comments: 10 } }), { sort: "general", within: 1, comments: 10 });
  assert.deepEqual(more.taskOptions({ options: { sort: "x", within: 3, comments: 99 } }), { sort: "latest", within: 7, comments: 20 });
  assert.equal(more.douyinSearchUrl("九寨沟"), "https://www.douyin.com/search/%E4%B9%9D%E5%AF%A8%E6%B2%9F?type=video&sort_type=2&publish_time=7");
  assert.match(more.douyinSearchUrl("九寨沟", { sort: "latest", within: 1 }), /sort_type=2&publish_time=1$/);
  assert.match(more.douyinSearchUrl("九寨沟", { sort: "general", within: 0 }), /sort_type=0&publish_time=0$/);
});

test("采集器：按发布时间再筛一遍，没有发布时间的保留", () => {
  const now = Date.parse("2026-12-05T12:00:00Z");
  const items = [{ publishedAt: "2026-12-05T01:00:00Z" }, { publishedAt: "2026-11-01T00:00:00Z" }, { publishedAt: null }];
  assert.equal(more.withinWindow(items, 1, now).length, 2);
  assert.equal(more.withinWindow(items, 0, now).length, 3);
});

test("采集器：读抖音、小红书评论接口的返回，去重后按点赞取前几条", () => {
  const dy = more.douyinComments({
    comments: [
      { text: "排队排了三个小时，观光车太少", digg_count: 2300, user: { nickname: "游客A" }, ip_label: "四川" },
      { text: "", digg_count: 5 },
      { text: "风景是真的美", digg_count: 120, user: { nickname: "游客B" } },
    ],
  });
  assert.deepEqual(dy.map((c) => [c.text, c.likes, c.author, c.ip]), [
    ["排队排了三个小时，观光车太少", 2300, "游客A", "四川"],
    ["风景是真的美", 120, "游客B", null],
  ]);
  const xhs = more.xhsComments({ data: { comments: [{ content: "千万别周末去", like_count: "1.2万", user_info: { nickname: "小红" }, ip_location: "重庆" }] } });
  assert.deepEqual(xhs, [{ text: "千万别周末去", likes: 12000, author: "小红", ip: "重庆" }]);
  assert.deepEqual(more.douyinComments(null), []);
  const top = more.topComments([...dy, { text: "风景是真的美", likes: 1, author: null, ip: null }, { text: "门票贵", likes: 500, author: null, ip: null }], 2);
  assert.deepEqual(top.map((c) => c.text), ["排队排了三个小时，观光车太少", "门票贵"]);
});
