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

type Item = { url: string; title: string; summary?: string | null; content?: string | null; author?: string | null; publishedAt?: string | null; metrics?: Record<string, number>; raw?: unknown };
const rv = __test as {
  parseTime: (v: unknown, now?: number) => string | null;
  parseLooseJson: (t: string) => unknown;
  lowOnlyFilter: <T>(items: T[], lowOnly?: boolean) => T[];
  taskUnits: (t: unknown) => { query?: string; page?: string }[];
  taskOptions: (t: unknown) => Record<string, unknown>;
  heimaoSearchUrl: (q: string) => string;
  complaintsFromJson: (j: unknown) => Item[];
  complaintFromCard: (c: unknown, now?: number) => Item | null;
  ctripReviewUrl: (p: string, id: unknown) => string;
  reviewsFromJson: (j: unknown, pageUrl: string) => Item[];
  reviewFromCard: (c: unknown, pageUrl: string, now?: number) => Item | null;
  poiNameOf: (h1: unknown, title: unknown) => string | null;
};
const PAGE = "https://you.ctrip.com/sight/jiuzhaigou25/1452.html";
const TS = 1764986400; // 2025-12-06 10:00 北京时间

test("采集器：各种时间写法（时间戳、/Date()/、中文日期、几小时前、昨天、没写年份的）", () => {
  const now = Date.parse("2026-12-06T04:00:00Z"); // 北京时间 12:00
  const iso = new Date(TS * 1000).toISOString();
  assert.equal(rv.parseTime(TS), iso);
  assert.equal(rv.parseTime(String(TS)), iso);
  assert.equal(rv.parseTime(TS * 1000), iso);
  assert.equal(rv.parseTime(`/Date(${TS * 1000}+0800)/`), iso);
  assert.equal(rv.parseTime("2026-12-05 10:30"), "2026-12-05T02:30:00.000Z");
  assert.equal(rv.parseTime("2026年12月5日"), "2026-12-04T16:00:00.000Z");
  assert.equal(rv.parseTime("2026-12-05IP属地：四川"), "2026-12-04T16:00:00.000Z");
  assert.equal(rv.parseTime("3小时前", now), "2026-12-06T01:00:00.000Z");
  assert.equal(rv.parseTime("昨天 10:30", now), "2026-12-05T02:30:00.000Z");
  assert.equal(rv.parseTime("12-05", now), "2026-12-04T16:00:00.000Z");
  assert.equal(rv.parseTime("12月25日", now), "2025-12-24T16:00:00.000Z", "算出来在将来的是去年");
  assert.equal(rv.parseTime("不知道"), null);
  assert.equal(rv.parseTime(""), null);
  assert.deepEqual(rv.parseLooseJson('jQuery1123_456({"a":1});'), { a: 1 });
  assert.equal(rv.parseLooseJson("<html></html>"), null);
});

test("黑猫投诉：从接口返回里找投诉（搜索、商家投诉两种层级都认），投诉对象和诉求拼进摘要", () => {
  const main = {
    sn: "17403344206",
    title: "<span style='color:red'>九寨沟</span>景区拒绝退还未使用的观光车票",
    summary: "国庆期间在官网买了观光车票，因天气原因未能使用，申请退款被拒。",
    url: "//tousu.sina.com.cn/complaint/view/17403344206/",
    timestamp: String(TS),
    cotitle: "九寨沟景区",
    appeal: "退款",
    cost: "240",
    status: "处理中",
  };
  const search = {
    result: {
      status: { code: 0, msg: "" },
      data: {
        pager: { current: 1, page_amount: 1, item_count: 3 },
        lists: [
          { main, author: { title: "勇敢喵" } },
          { main: { sn: "17403344207", title: "只有编号的投诉", timestamp: TS, cost: "0", status: 4 }, author: {} },
          { main: { title: "商家主页不是投诉", url: "//tousu.sina.com.cn/company/view/?couid=1" } },
        ],
      },
    },
  };
  const list = rv.complaintsFromJson(search);
  assert.equal(list.length, 2);
  assert.deepEqual(list[0], {
    url: "https://tousu.sina.com.cn/complaint/view/17403344206/",
    title: "九寨沟景区拒绝退还未使用的观光车票",
    summary: "投诉对象：九寨沟景区；诉求：退款；涉诉金额：240 元；进度：处理中\n国庆期间在官网买了观光车票，因天气原因未能使用，申请退款被拒。",
    author: "勇敢喵",
    siteName: "黑猫投诉",
    publishedAt: new Date(TS * 1000).toISOString(),
    platform: "complaint",
    raw: { sn: "17403344206" },
  });
  assert.deepEqual([list[1]!.url, list[1]!.summary, list[1]!.author], ["https://tousu.sina.com.cn/complaint/view/17403344207/", null, null]);
  assert.equal(rv.complaintsFromJson({ result: { data: { complaints: [{ main, author: { title: "勇敢喵" } }] } } }).length, 1);
  assert.deepEqual(rv.complaintsFromJson({ result: { data: { lists: [] } } }), []);
  assert.equal(rv.heimaoSearchUrl("九寨沟 门票"), "https://tousu.sina.com.cn/index/search/?keywords=%E4%B9%9D%E5%AF%A8%E6%B2%9F%20%E9%97%A8%E7%A5%A8&t=1");
});

test("黑猫投诉：读不到接口时读页面上的投诉卡片", () => {
  const card = rv.complaintFromCard({
    url: "//tousu.sina.com.cn/complaint/view/17403344206",
    title: "九寨沟景区拒绝退票",
    summary: "因天气原因未能入园，申请退款被拒。",
    author: "勇敢喵",
    time: "2026-12-06",
    facts: ["[投诉对象]九寨沟景区", "[投诉要求]退款,道歉", "回复"],
  });
  assert.deepEqual(card, {
    url: "https://tousu.sina.com.cn/complaint/view/17403344206",
    title: "九寨沟景区拒绝退票",
    summary: "投诉对象：九寨沟景区；诉求：退款,道歉\n因天气原因未能入园，申请退款被拒。",
    author: "勇敢喵",
    siteName: "黑猫投诉",
    publishedAt: "2026-12-05T16:00:00.000Z",
    platform: "complaint",
  });
  assert.equal(rv.complaintFromCard({ url: "https://tousu.sina.com.cn/company/view/?couid=1", title: "商家" }), null);
});

test("携程点评：从接口返回里找点评（不依赖层级和字段名），打分、时间、作者都带上", () => {
  const json = {
    ResponseStatus: { Ack: "Success" },
    result: {
      totalCount: 2,
      items: [
        {
          commentId: 123456789,
          userInfo: { userNick: "M33***", userImage: "https://x/1.jpg" },
          score: 2,
          content: "观光车排队排了三个小时，  工作人员态度也差。\n不推荐国庆去。",
          publishTime: `/Date(${TS * 1000}+0800)/`,
          ipLocatedName: "四川",
          usefulCount: 3,
          images: [{ imageSrcUrl: "https://x/2.jpg" }],
        },
        { commentId: 123456790, userInfo: { userNick: "游客B" }, score: 5, content: "风景太美了", publishTime: `/Date(${TS * 1000}+0800)/`, usefulCount: 0 },
      ],
      tags: [{ tagId: 1, tagName: "差评", totalCount: 10 }],
    },
  };
  const list = rv.reviewsFromJson(json, PAGE);
  assert.equal(list.length, 2);
  assert.deepEqual(list[0], {
    url: `${PAGE}?commentId=123456789`,
    title: "观光车排队排了三个小时， 工作人员态度也差",
    summary: "观光车排队排了三个小时， 工作人员态度也差。 不推荐国庆去。",
    content: "观光车排队排了三个小时， 工作人员态度也差。 不推荐国庆去。",
    author: "M33***",
    siteName: "携程",
    publishedAt: new Date(TS * 1000).toISOString(),
    platform: "review",
    metrics: { rating: 2, likes: 3 },
    raw: { commentId: "123456789", ip: "四川" },
  });
  assert.deepEqual(list[1]!.metrics, { rating: 5 });
  // 接口改版换了层级和字段名也认得
  const [alt] = rv.reviewsFromJson({ data: { commentList: [{ id: "c-1", commentContent: "门票贵", star: "1", commentTime: "2026-12-05 10:30", nickName: "小王" }] } }, PAGE);
  assert.deepEqual([alt!.url, alt!.metrics, alt!.publishedAt, alt!.author], [`${PAGE}?commentId=c-1`, { rating: 1 }, "2026-12-05T02:30:00.000Z", "小王"]);
  // 不像点评的（标签、热词）不要；别的刻度的分数不要
  assert.deepEqual(rv.reviewsFromJson({ result: { hotTags: [{ id: 1, text: "好评" }] } }, PAGE), []);
  assert.deepEqual(rv.reviewsFromJson({ items: [{ id: 1, content: "还行", score: 45 }] }, PAGE)[0]!.metrics, {});
});

test("携程点评：只要中差评、读页面卡片兜底、景点名、点评链接", () => {
  const items = [{ metrics: { rating: 2 } }, { metrics: { rating: 4 } }, { metrics: {} }, {}];
  assert.equal(rv.lowOnlyFilter(items, true).length, 3, "4 分的去掉，没有打分的留给 AI 判断");
  assert.equal(rv.lowOnlyFilter(items, false).length, 4);
  assert.equal(rv.lowOnlyFilter(items).length, 4);
  const raw = { text: " 排队太久了，体验很差 ", time: "2026-12-05IP属地：四川", user: "M33***", score: "2分 不佳" };
  const card = rv.reviewFromCard(raw, PAGE)!;
  assert.match(card.url, /\?commentId=h[0-9a-f]{16}$/);
  assert.deepEqual([card.metrics, card.publishedAt, card.author, card.title], [{ rating: 2 }, "2026-12-04T16:00:00.000Z", "M33***", "排队太久了，体验很差"]);
  assert.equal(rv.reviewFromCard({ ...raw }, PAGE)!.url, card.url, "同一条点评每轮算出来的编号一样，不会重复入库");
  assert.equal(rv.reviewFromCard({ text: "  " }, PAGE), null);
  assert.equal(rv.poiNameOf("九寨沟风景区", ""), "九寨沟风景区");
  assert.equal(rv.poiNameOf("", "九寨沟风景区攻略,九寨沟风景区门票/游玩攻略/地址/图片/门票价格【携程攻略】"), "九寨沟风景区");
  assert.equal(rv.ctripReviewUrl(`${PAGE}?scene=online`, 1), `${PAGE}?commentId=1`);
});

test("采集器：搜索型平台按搜索词、携程按景点页；不认识的平台跳过（旧版采集器同理）", () => {
  assert.deepEqual(rv.taskUnits({ site: "heimao", queries: ["九寨沟", "九寨沟 门票"] }), [{ query: "九寨沟" }, { query: "九寨沟 门票" }]);
  assert.deepEqual(rv.taskUnits({ site: "ctrip", queries: [], pages: [PAGE] }), [{ page: PAGE }]);
  assert.deepEqual(rv.taskUnits({ site: "ctrip", queries: ["九寨沟"] }), []);
  assert.deepEqual(rv.taskUnits({ site: "meituan", queries: ["九寨沟"] }), []);
  assert.deepEqual(rv.taskOptions({ options: { sort: "latest", within: 7, comments: 0, lowOnly: true } }), { sort: "latest", within: 7, comments: 0, lowOnly: true });
  assert.deepEqual(rv.taskOptions({ options: { within: 180 } }), { sort: "latest", within: 180, comments: 0 });
});
