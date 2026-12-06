import "./setup.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { cleanSo360Url, parseSo360, so360Url } from "../src/server/collect/search/so360.ts";
import { buildDeepseekQueries, markdownToText, platformOfUrl, searchDeepseek } from "../src/server/collect/search/deepseek.ts";
import { extractArticle, parseCnDateTime } from "../src/server/lib/article.ts";
import { decode } from "../src/server/lib/http.ts";
import { extractJsonList, feedToRawItems, fillTemplate } from "../src/server/collect/extract.ts";
import { titleFingerprint } from "../src/server/collect/store.ts";
import { toCsv } from "../src/server/lib/csv.ts";

// 结构与 2026-12 实测的 news.so.com 结果页一致（精简）
const SO360_HTML = `
<ul class="result" id="news">
<li class="full-txt res-list pure-txt" data-from="news" data-url="http://www.abazhou.gov.cn/abazhou/c101955/202612/771b.shtml">
  <a href="http://www.abazhou.gov.cn/abazhou/c101955/202612/771b.shtml" title="九寨沟县马脑壳金矿采选工程取得用地预审意见书">
  <h3 class="g-title js-title"><div class="g-txt-inner"><em>九寨沟县</em>马脑壳金矿采选工程</div></h3>
  <p class="summary g-ellipsis3">本网讯 11月25日,四川省自然资源厅挂网公布……</p>
  <p class="g-linkinfo info b-info"><cite class="sitename">阿坝州政府网</cite><span class="g-linkinfo-txt g-c-gray time">3小时前</span></p></a>
</li>
<li class="full-txt res-list group" data-from="news" data-url="https://sc.cnr.cn/scpd/jdt/20260809/t2026.shtml?sign=ABZ0cnNf">
  <a href="https://sc.cnr.cn/scpd/jdt/20260809/t2026.shtml?sign=ABZ0cnNf" title="峨眉山景区回应游客投诉&quot;排队4小时&quot;">
  <h3 class="g-title"><div class="g-txt-inner">峨眉山景区回应</div></h3>
  <p class="summary">游客反映……</p>
  <p class="g-linkinfo"><cite class="sitename">央广网四川频道</cite><span class="g-linkinfo-txt g-c-gray time">2026-08-09 09:03</span></p></a>
  <img class="g-img" src="https://so2.360tres.com/dmfd/123.jpg"/>
</li>
</ul>`;

test("360 新闻结果页解析：原文链接、完整标题、来源媒体、相对/绝对时间", () => {
  const now = new Date("2026-12-04T12:00:00+08:00");
  const items = parseSo360(SO360_HTML, now);
  assert.equal(items.length, 2);
  assert.equal(items[0]!.siteName, "阿坝州政府网");
  assert.equal(items[0]!.title, "九寨沟县马脑壳金矿采选工程取得用地预审意见书");
  assert.equal(items[0]!.publishedAt, new Date("2026-12-04T09:00:00+08:00").toISOString());
  assert.equal(items[1]!.title, '峨眉山景区回应游客投诉"排队4小时"');
  assert.equal(items[1]!.url, "https://sc.cnr.cn/scpd/jdt/20260809/t2026.shtml", "去掉 360 追加的 sign 参数");
  assert.equal(items[1]!.publishedAt, new Date("2026-08-09T09:03:00+08:00").toISOString());
  assert.match(so360Url("九寨沟", "scol.com.cn", 2), /q=%E4%B9%9D%E5%AF%A8%E6%B2%9F\+site%3Ascol\.com\.cn&rank=pdate&pn=2/);
  assert.equal(cleanSo360Url("https://www.360kuai.com/pc/9d2b?cota=3&kuai_so=1&refer_scene=so_3&sign=360_da"), "https://www.360kuai.com/pc/9d2b");
});

test("DeepSeek 查询拼装：site 用 OR 连接、超过 128 字自动拆分、after 日期", () => {
  const now = new Date("2026-12-04T00:00:00Z");
  assert.deepEqual(buildDeepseekQueries("九寨沟", { days: 3 }, now), ["九寨沟 after:2026-12-01"]);
  assert.deepEqual(buildDeepseekQueries("九寨沟", { sites: ["scol.com.cn", "https://www.thecover.cn/news"] }, now), ["九寨沟 site:scol.com.cn OR site:thecover.cn"]);
  const many = Array.from({ length: 12 }, (_, i) => `site${i}.example.com`);
  const qs = buildDeepseekQueries("九寨沟", { sites: many }, now);
  assert.ok(qs.length > 1);
  assert.ok(qs.every((q) => q.length <= 128));
  assert.equal(qs.join(" ").match(/site:/g)?.length, 12);
});

test("DeepSeek 搜索结果映射与错误提示", async () => {
  const fake = (async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as { query: string; need_content: boolean };
    assert.equal(body.need_content, true);
    return new Response(
      JSON.stringify({
        results: [
          { title: "九寨沟景区发生游客冲突", url: "https://sc.cnr.cn/a.shtml", snippet: "短摘要", summary: "长摘要", content: "正文".repeat(50), site_name: "央广网", date: "2026-11-04T07:59:00+00:00" },
          { title: "微博网友吐槽", url: "https://weibo.com/123/abc", summary: "排队太久" },
          { title: "", url: "https://bad" },
        ],
      }),
      { status: 200 },
    );
  }) as typeof fetch;
  const items = await searchDeepseek("sk-test", {}, { query: "九寨沟", limit: 10, log: () => undefined }, fake);
  assert.equal(items.length, 2);
  assert.equal(items[0]!.summary, "长摘要");
  assert.equal(items[0]!.siteName, "央广网");
  assert.equal(items[1]!.platform, "weibo");
  const denied = (async () => new Response("no", { status: 402 })) as unknown as typeof fetch;
  await assert.rejects(searchDeepseek("sk", {}, { query: "x", limit: 5, log: () => undefined }, denied), /余额不足/);
  await assert.rejects(searchDeepseek("", {}, { query: "x", limit: 5, log: () => undefined }), /未配置 DeepSeek 密钥/);
  assert.equal(platformOfUrl("https://www.xiaohongshu.com/explore/1"), "xhs");
  assert.equal(platformOfUrl("https://www.douyin.com/video/1"), "douyin");
  assert.equal(markdownToText("# 标题\n\n![图](a.png)正文[链接](http://x)"), "标题\n\n正文链接");
});

test("正文抽取：识别常见正文容器、去掉导航和分享、取 meta 发布时间", () => {
  const html = `<html><head><title>九寨沟恢复开放_四川在线</title>
    <meta property="og:site_name" content="四川在线"><meta name="publishdate" content="2026-07-29 14:32">
    </head><body><div class="nav"><a href="/">首页</a><a href="/a">旅游</a></div>
    <div class="article-content"><p>7月29日，记者从九寨沟风景名胜区管理局获悉，经过清淤除患、全域安全隐患排查及专业评估，景区具备全域开放条件。</p>
    <p>自7月30日起正式全域恢复开放，游客可通过官方渠道预约购票，景区将根据客流情况动态调整接待量。</p><p>分享到：</p></div>
    <div class="share">微信 微博</div><div class="footer">版权所有</div></body></html>`;
  const a = extractArticle(html);
  assert.equal(a.siteName, "四川在线");
  assert.equal(a.publishedAt, new Date("2026-07-29T14:32:00+08:00").toISOString());
  assert.match(a.content, /全域恢复开放/);
  assert.doesNotMatch(a.content, /分享到|版权所有|首页/);
});

test("正文抽取：<br> 分段的老式政府站页面", () => {
  const html = `<html><body><table><tr><td class="bt">关于景区限流的通告</td></tr><tr><td>
    各位游客：<br>为保障游览安全，自即日起景区实行分时预约，每日最大承载量为4万人次。<br>
    请游客提前通过官方小程序预约，未预约游客将无法入园。<br>景区管理局将根据天气情况适时调整开放区域。<br>特此通告。
    </td></tr></table><div class="time">发布时间：2026年10月1日 08:00</div></body></html>`;
  const a = extractArticle(html);
  assert.match(a.content, /分时预约/);
  assert.equal(a.publishedAt, new Date("2026-10-01T08:00:00+08:00").toISOString());
  assert.equal(extractArticle("<html><body><p>太短</p></body></html>").content, "");
});

test("编码识别：只在 meta 里声明 GBK 的页面也能正确解码", () => {
  const gbk = Buffer.from([0xbe, 0xc5, 0xd5, 0xaf, 0xb9, 0xb5]); // 「九寨沟」的 GBK 编码
  const html = Buffer.concat([Buffer.from('<html><head><meta charset="gbk"></head><body>'), gbk, Buffer.from("</body></html>")]);
  assert.match(decode(html, "text/html"), /九寨沟/);
  assert.equal(parseCnDateTime("2026-12-03 14:47"), new Date("2026-12-03T14:47:00+08:00").toISOString());
  assert.equal(parseCnDateTime("2099-01-01"), null, "未来日期视为误识别");
});

test("JSON 列表与搜索模板：字段映射、互动量、{{query_json}}", () => {
  const data = { data: { list: [{ t: "九寨沟游客投诉", link: "https://x.com/1", n: { like: "12" }, ts: 1764900000, src: "某平台" }] } };
  const items = extractJsonList(data, { listPath: "data.list", fieldMap: { title: "t", url: "link", likes: "n.like", publishedAt: "ts", siteName: "src" } }, "https://x.com");
  assert.equal(items[0]!.metrics?.likes, 12);
  assert.equal(items[0]!.siteName, "某平台");
  assert.ok(items[0]!.publishedAt);
  assert.equal(fillTemplate('{"q":"{{query_json}}"}', '九寨"沟'), '{"q":"九寨\\"沟"}');
  assert.equal(fillTemplate("https://s.com/?q={{query}}", "九寨沟 门票"), "https://s.com/?q=%E4%B9%9D%E5%AF%A8%E6%B2%9F%20%E9%97%A8%E7%A5%A8");
});

test("标题指纹：去掉站名后缀和标点，短标题不参与折叠", () => {
  assert.equal(titleFingerprint("九寨沟景区全域恢复开放_四川在线"), titleFingerprint("九寨沟景区全域恢复开放 - 网易"));
  assert.equal(titleFingerprint("九寨沟"), "");
});

test("CSV：带 BOM、转义引号与换行、防公式注入", () => {
  const csv = toCsv(["标题", "分数"], [['含,逗号和"引号"', 2], ["=HYPERLINK()", null]]);
  assert.ok(csv.startsWith("﻿标题,分数\r\n"));
  assert.match(csv, /"含,逗号和""引号""",2/);
  assert.match(csv, /'=HYPERLINK\(\),/);
});

test("公众号文章：正文、公众号名称、发布时间（写在页面脚本里）", () => {
  const html = `<!DOCTYPE html><html><head>
    <meta property="og:title" content="九寨沟冬季门票优惠来了" />
    <meta property="og:site_name" content="微信公众平台" />
    <meta name="author" content="小九" />
  </head><body>
    <div id="img-content">
      <h1 class="rich_media_title" id="activity-name">九寨沟冬季门票优惠来了</h1>
      <div id="meta_content"><span class="rich_media_meta">原创</span><a id="js_name" href="javascript:void(0);">九寨沟发布</a><em id="publish_time"></em></div>
      <div class="rich_media_content js_underline_content" id="js_content" style="visibility: hidden;">
        <section><p>即日起至明年3月31日，九寨沟景区实行冬季门票价格，门票由旺季的169元调整为80元，观光车票价格不变。</p>
        <p>景区提醒游客提前通过官方渠道实名预约，错峰出行，注意防寒保暖，冰雪路段请听从工作人员引导。</p></section>
      </div>
    </div>
    <script type="text/javascript">var nickname = htmlDecode("九寨沟发布"); var ct = "1733369400";</script>
  </body></html>`;
  const a = extractArticle(html);
  assert.equal(a.title, "九寨沟冬季门票优惠来了");
  assert.equal(a.siteName, "九寨沟发布");
  assert.equal(a.author, "小九");
  assert.equal(a.publishedAt, new Date(1733369400 * 1000).toISOString());
  assert.match(a.content, /冬季门票价格[\s\S]*防寒保暖/);
});

test("WeWe RSS 的公众号订阅（Atom）：标题、文章链接、公众号名、发布时间", () => {
  const xml = `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <id>https://wewe.example.com/feeds/all.atom</id>
  <title>WeWe-RSS All</title>
  <updated>2026-12-05T02:00:00.000Z</updated>
  <entry>
    <title type="html"><![CDATA[九寨沟冬季门票优惠来了]]></title>
    <id>https://mp.weixin.qq.com/s/AbCdEf123</id>
    <link href="https://mp.weixin.qq.com/s/AbCdEf123"/>
    <updated>2026-12-05T01:30:00.000Z</updated>
    <author><name>九寨沟发布</name></author>
  </entry>
</feed>`;
  const [it] = feedToRawItems(xml, { limit: 10 });
  assert.equal(it?.title, "九寨沟冬季门票优惠来了");
  assert.equal(it?.url, "https://mp.weixin.qq.com/s/AbCdEf123");
  assert.equal(it?.author, "九寨沟发布");
  assert.equal(it?.publishedAt, "2026-12-05T01:30:00.000Z");
});
