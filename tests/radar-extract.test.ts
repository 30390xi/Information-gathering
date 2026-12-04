import assert from "node:assert/strict";
import { test } from "node:test";

process.env.DATABASE_PATH = ":memory:";
process.env.SITE_MODE = "selfhost";

const { parseLooseDate, extractHtmlList, extractJsonList, feedToRawItems, fillTemplate, absoluteHttpUrl } = await import("../src/server/radar/extract.ts");
const { unwrapBingLink } = await import("../src/server/radar/providers.ts");
const { KeyedPool, backoffDelayMs, hostKeyOf } = await import("../src/server/radar/pool.ts");
const { computeNotifyAfter, inQuiet, quietEndsAt, nextZonedMinute, parseQuiet } = await import("../src/server/radar/timeutil.ts");
const { DEFAULT_MONITOR_NOTIFY } = await import("../src/shared/radar-types.ts");

const NOW = new Date("2026-12-03T12:00:00");

test("parseLooseDate：相对时间、中文日期、英文相对时间、时间戳与 ISO", () => {
  const h = (iso: string | null) => (iso ? (NOW.getTime() - Date.parse(iso)) / 3_600_000 : NaN);
  assert.equal(h(parseLooseDate("刚刚", NOW)), 0);
  assert.equal(h(parseLooseDate("3 小时前", NOW)), 3);
  assert.equal(h(parseLooseDate("15分钟前", NOW)), 0.25);
  assert.equal(h(parseLooseDate("2 days ago", NOW)), 48);
  assert.equal(h(parseLooseDate("5 hours ago", NOW)), 5);
  const y = new Date(parseLooseDate("昨天 08:30", NOW)!);
  assert.equal(y.getDate(), 2);
  assert.equal(y.getHours(), 8);
  const cn = new Date(parseLooseDate("2026年11月30日 10:05", NOW)!);
  assert.deepEqual([cn.getFullYear(), cn.getMonth() + 1, cn.getDate(), cn.getHours(), cn.getMinutes()], [2026, 11, 30, 10, 5]);
  const noYearFuture = new Date(parseLooseDate("12月25日", NOW)!);
  assert.equal(noYearFuture.getFullYear(), 2025, "没写年份且在未来的日期按去年算");
  assert.equal(new Date(parseLooseDate("2026/12/01", NOW)!).getDate(), 1);
  assert.equal(parseLooseDate("1764806400", NOW), new Date(1764806400 * 1000).toISOString());
  assert.equal(parseLooseDate("2026-12-01T10:00:00Z", NOW), "2026-12-01T10:00:00.000Z");
  assert.equal(parseLooseDate("not a date", NOW), null);
  assert.equal(parseLooseDate("", NOW), null);
});

test("extractHtmlList：相对链接补全、时间属性、标题回退、去重与 limit", () => {
  const html = `
    <ul class="news">
      <li><a class="t" href="/a/1">第一条 <b>新闻</b></a><time datetime="2026-12-01T10:00:00Z">昨天</time><p class="s">摘要一</p><img data-src="/i/1.jpg"></li>
      <li><a class="t" href="https://other.com/2" title="标题来自 title 属性"></a><span class="when">3 小时前</span></li>
      <li><a class="t" href="/a/1">重复链接</a></li>
      <li><a class="t" href="javascript:void(0)">脚本链接</a></li>
      <li><span>没有链接</span></li>
    </ul>`;
  const items = extractHtmlList(html, { itemSelector: "ul.news > li", linkSelector: "a.t", summarySelector: ".s", timeSelector: "time", timeAttr: "datetime" }, "https://site.com/list/");
  assert.equal(items.length, 2);
  assert.equal(items[0]!.url, "https://site.com/a/1");
  assert.equal(items[0]!.title, "第一条 新闻");
  assert.equal(items[0]!.summary, "摘要一");
  assert.equal(items[0]!.publishedAt, "2026-12-01T10:00:00.000Z");
  assert.equal(items[0]!.imageUrl, "https://site.com/i/1.jpg");
  assert.equal(items[1]!.title, "标题来自 title 属性");
  const timed = extractHtmlList(html, { itemSelector: "ul.news > li", timeSelector: ".when" }, "https://site.com/");
  assert.ok(timed[1]!.publishedAt, "文字形式的相对时间也能解析");
  assert.equal(extractHtmlList(html, { itemSelector: "ul.news > li", limit: 1 }, "https://site.com/").length, 1);
  assert.throws(() => extractHtmlList(html, { itemSelector: "" }, "https://site.com/"), /itemSelector/);
  assert.throws(() => extractHtmlList(html, { itemSelector: "ul[[" }, "https://site.com/"), /选择器无效/);
});

test("extractJsonList：点路径、自动找数组、模板字段、秒级时间戳", () => {
  const data = { code: 0, data: { list: [
    { id: 7, name: "开源项目 A", slug: "a", desc: "简介", ts: 1764806400, user: { nick: "张三" } },
    { id: 8, name: "", slug: "b" },
    { id: 9, name: "项目 C", slug: "c", ts: "3 小时前" },
  ] } };
  const items = extractJsonList(data, { listPath: "data.list", fieldMap: { title: "name", url: "https://hub.example/{slug}", summary: "desc", publishedAt: "ts", author: "user.nick", id: "id" } }, "https://hub.example/");
  assert.equal(items.length, 2, "没有标题的跳过");
  assert.equal(items[0]!.url, "https://hub.example/a");
  assert.equal(items[0]!.externalId, "7");
  assert.equal(items[0]!.author, "张三");
  assert.equal(items[0]!.publishedAt, new Date(1764806400 * 1000).toISOString());
  const auto = extractJsonList(data, { fieldMap: { title: "name", url: "https://hub.example/{slug}" } }, "https://hub.example/");
  assert.equal(auto.length, 2, "不写 listPath 时自动找第一个对象数组");
  assert.throws(() => extractJsonList(data, { listPath: "data.nope", fieldMap: { title: "name", url: "slug" } }, "https://x/"), /不是数组/);
  assert.throws(() => extractJsonList(data, { fieldMap: { title: "name" } }, "https://x/"), /title 和 url/);
});

test("feedToRawItems：RSS 与 Atom 都能解析", () => {
  const rss = `<?xml version="1.0"?><rss><channel><item><title>RSS 标题</title><link>https://r.example/1</link><pubDate>Wed, 02 Dec 2026 10:09:26 GMT</pubDate><description>&lt;p&gt;描述&lt;/p&gt;</description></item></channel></rss>`;
  const atom = `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><entry><title>Atom 标题</title><link href="https://a.example/1"/><id>tag:1</id><updated>2026-12-01T00:00:00Z</updated><author><name>作者</name></author></entry></feed>`;
  const r = feedToRawItems(rss, { limit: 10 });
  assert.equal(r[0]!.title, "RSS 标题");
  assert.equal(r[0]!.summary, "描述");
  assert.equal(r[0]!.publishedAt, "2026-12-02T10:09:26.000Z");
  const a = feedToRawItems(atom, { limit: 10 });
  assert.equal(a[0]!.url, "https://a.example/1");
  assert.equal(a[0]!.externalId, "tag:1");
});

test("URL 工具：Bing 跳转链接还原、模板填充、只放行 http(s)", () => {
  assert.equal(
    unwrapBingLink("http://www.bing.com/news/apiclick.aspx?ref=FexRss&aid=&tid=x&url=https%3a%2f%2ffinance.sina.com.cn%2fdoc.shtml&c=1"),
    "https://finance.sina.com.cn/doc.shtml",
  );
  assert.equal(unwrapBingLink("https://example.com/a"), "https://example.com/a");
  assert.equal(fillTemplate("https://s.example/q?k={{query}}&raw={{ query_raw }}", "华为 发布"), "https://s.example/q?k=%E5%8D%8E%E4%B8%BA%20%E5%8F%91%E5%B8%83&raw=华为 发布");
  assert.equal(absoluteHttpUrl("javascript:alert(1)", "https://x/"), null);
  assert.equal(absoluteHttpUrl("//cdn.example/a", "https://x/"), "https://cdn.example/a");
  assert.equal(hostKeyOf("https://www.Example.com/x", "fallback"), "example.com");
  assert.equal(hostKeyOf("not a url", "fallback"), "fallback");
});

test("KeyedPool：全局并发上限、同键串行、冷却间隔、同 id 不重复", async () => {
  const pool = new KeyedPool(2);
  const order: string[] = [];
  const gate: Record<string, () => void> = {};
  const job = (name: string) => () => new Promise<void>((resolve) => {
    order.push("start:" + name);
    gate[name] = () => {
      order.push("end:" + name);
      resolve();
    };
  });
  assert.equal(pool.tryRun("a", "host1", 0, job("a")), true);
  assert.equal(pool.tryRun("a", "host1", 0, job("a2")), false, "同 id 在跑");
  assert.equal(pool.tryRun("b", "host1", 0, job("b")), false, "同键在跑");
  assert.equal(pool.tryRun("c", "host2", 0, job("c")), true);
  assert.equal(pool.tryRun("d", "host3", 0, job("d")), false, "全局满载");
  await new Promise((r) => setTimeout(r, 5));
  gate.a!();
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(pool.tryRun("b", "host1", 0, job("b")), true, "键释放后可以跑");
  await new Promise((r) => setTimeout(r, 5));
  gate.b!();
  gate.c!();
  await pool.idle();
  assert.deepEqual(order.filter((x) => x.startsWith("start")), ["start:a", "start:c", "start:b"]);

  const cooled = new KeyedPool(3);
  cooled.tryRun("x", "k", 60_000, async () => undefined);
  await cooled.idle();
  assert.equal(cooled.tryRun("y", "k", 60_000, async () => undefined), false, "冷却期内同键不放行");
  assert.equal(cooled.tryRun("y", "k", 60_000, async () => undefined, Date.now() + 61_000), true, "冷却期过后放行");
});

test("退避：指数增长、封顶「间隔 + 6 小时」、抖动 ±10%", () => {
  assert.equal(backoffDelayMs(600, 0, 0.5), 600_000);
  assert.equal(backoffDelayMs(600, 1, 0.5), 1_200_000);
  assert.equal(backoffDelayMs(600, 3, 0.5), 4_800_000);
  assert.equal(backoffDelayMs(3600, 10, 0.5), (3600 + 6 * 3600) * 1000);
  assert.equal(backoffDelayMs(600, 0, 0), 540_000);
  assert.equal(backoffDelayMs(600, 0, 1), 660_000);
});

test("时区调度：免打扰判断与结束时刻、每日定时、攒批窗口", () => {
  const at = new Date("2026-12-03T23:40:00Z");
  assert.deepEqual(parseQuiet("23:30-08:00"), { start: 1410, end: 480 });
  assert.equal(parseQuiet("8:00-9:00"), null);
  assert.equal(inQuiet("23:30-08:00", "UTC", at), true);
  assert.equal(inQuiet("23:30-08:00", "UTC", new Date("2026-12-03T12:00:00Z")), false);
  assert.equal(inQuiet("23:30-08:00", "Asia/Shanghai", at), true, "上海 07:40 仍在免打扰");
  assert.equal(quietEndsAt("23:30-08:00", "UTC", at)?.toISOString(), "2026-12-04T08:00:00.000Z");
  assert.equal(quietEndsAt("23:30-08:00", "UTC", new Date("2026-12-03T12:00:00Z")), null);
  assert.equal(nextZonedMinute(9 * 60, "UTC", new Date("2026-12-03T10:00:00Z")).toISOString(), "2026-12-04T09:00:00.000Z");
  const base = { ...DEFAULT_MONITOR_NOTIFY, timezone: "UTC" };
  const now = new Date("2026-12-03T10:00:00Z");
  assert.equal(computeNotifyAfter({ ...base, mode: "instant" }, now), now.toISOString());
  assert.equal(computeNotifyAfter({ ...base, mode: "batch", batchMinutes: 30 }, now), "2026-12-03T10:30:00.000Z");
  assert.equal(computeNotifyAfter({ ...base, mode: "daily", dailyAt: "09:00" }, now), "2026-12-04T09:00:00.000Z");
  assert.equal(computeNotifyAfter({ ...base, mode: "daily", dailyAt: "18:30" }, now), "2026-12-03T18:30:00.000Z");
});
