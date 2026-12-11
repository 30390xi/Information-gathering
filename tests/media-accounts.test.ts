/**
 * 账号表格：官方媒体库的账号表、微博账号信息源的「其它账号」表。
 * 微博 uid 解析、表格行与存储互转、从 Excel 粘贴、重复与保存前检查，以及服务端的清理。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { weiboUidOf, type MediaEntry } from "../src/shared/types.ts";
import {
  duplicateOf,
  duplicateUidOf,
  mediaProblems,
  namesOf,
  newRow,
  newWeiboRow,
  parsePastedAccounts,
  parsePastedWeibo,
  platformFromText,
  rowsOf,
  weiboAccountsOfRows,
  weiboRowsOf,
} from "../src/web/src/lib/mediaAccounts.ts";
import { cleanMediaList } from "../src/server/tibet/settings.ts";
import { cleanSourceConfig } from "../src/server/collect/sources.ts";
import { matchMedia } from "../src/server/tibet/media.ts";

const entry = (over: Partial<MediaEntry> = {}): MediaEntry => ({ name: "人民日报", level: "central", aliases: [], domains: [], accounts: [], enabled: true, ...over });
const plain = (rows: { platform: string; name: string; uid: string }[]) => rows.map(({ platform, name, uid }) => ({ platform, name, uid }));
const plainW = (rows: { name: string; uid: string }[]) => rows.map(({ name, uid }) => ({ name, uid }));

test("微博 uid：数字、主页链接、博文链接里的作者都认；看不出 uid 的链接返回空", () => {
  assert.equal(weiboUidOf(" 2803301701 "), "2803301701");
  assert.equal(weiboUidOf("uid：2803301701"), "2803301701");
  assert.equal(weiboUidOf("https://weibo.com/u/2803301701?refer_flag=1001030103_"), "2803301701");
  assert.equal(weiboUidOf("weibo.com/u/2803301701"), "2803301701", "不带 https");
  assert.equal(weiboUidOf("https://weibo.com/2803301701/OabcXYZ12"), "2803301701", "博文链接里的作者 uid");
  assert.equal(weiboUidOf("https://m.weibo.cn/u/2803301701"), "2803301701");
  assert.equal(weiboUidOf("https://m.weibo.cn/profile/2803301701"), "2803301701");
  assert.equal(weiboUidOf("https://weibo.com/p/1005052803301701/home"), "2803301701");
  assert.equal(weiboUidOf("https://weibo.com/rmrb"), "", "个性域名里没有 uid");
  assert.equal(weiboUidOf("https://m.weibo.cn/status/4987654321098765"), "", "博文 id 不是 uid");
  assert.equal(weiboUidOf("https://www.douyin.com/user/123456789"), "", "别的网站");
  assert.equal(weiboUidOf(""), "");
});

test("表格行和存储互转：不限平台进 aliases，标了平台的进 accounts，uid 只给微博留", () => {
  const m = entry({
    aliases: ["人民网", "人民日报客户端"],
    accounts: [
      { platform: "weibo", name: "人民日报", uid: "2803301701" },
      { platform: "wechat", name: "人民日报" },
    ],
  });
  const rows = rowsOf(m);
  assert.deepEqual(plain(rows), [
    { platform: "", name: "人民网", uid: "" },
    { platform: "", name: "人民日报客户端", uid: "" },
    { platform: "weibo", name: "人民日报", uid: "2803301701" },
    { platform: "wechat", name: "人民日报", uid: "" },
  ]);
  assert.deepEqual(namesOf(rows), { aliases: m.aliases, accounts: m.accounts }, "原样转回去");
  assert.equal(new Set(rows.map((r) => r.id)).size, rows.length, "每行 id 不同");

  // 微博账号改成抖音：uid 不再保存；不限平台的名称改成微博：挪进 accounts
  const edited = rows.map((r, i) => (i === 2 ? { ...r, platform: "douyin" as const } : i === 0 ? { ...r, platform: "weibo" as const } : r));
  assert.deepEqual(namesOf(edited), {
    aliases: ["人民日报客户端"],
    accounts: [
      { platform: "weibo", name: "人民网" },
      { platform: "douyin", name: "人民日报" },
      { platform: "wechat", name: "人民日报" },
    ],
  });

  // 空行丢掉、名称去掉首尾空格；填了 uid 没填名称的微博账号留着（保存前拦下来提示）
  assert.deepEqual(namesOf([newRow("", "  "), newRow("wechat", ""), newRow("", " 人民网 "), newRow("weibo", "", "2803301701"), newRow("weibo", "  ")]), {
    aliases: ["人民网"],
    accounts: [{ platform: "weibo", name: "", uid: "2803301701" }],
  });
});

test("重复行：同一平台同名才算，标出前面那一行的行号", () => {
  const rows = [newRow("weibo", "人民日报"), newRow("wechat", "人民日报"), newRow("weibo", " 人民日报 "), newRow("", "人民网"), newRow("", "人民网"), newRow("weibo", "")];
  assert.deepEqual(duplicateOf(rows), [0, 0, 1, 0, 4, 0]);
});

test("平台名称：标签、代号、常见叫法都认，账号名不会被当成平台", () => {
  assert.equal(platformFromText("微博"), "weibo");
  assert.equal(platformFromText("新浪微博"), "weibo");
  assert.equal(platformFromText("微博账号"), "weibo");
  assert.equal(platformFromText("weibo"), "weibo");
  assert.equal(platformFromText("公众号"), "wechat");
  assert.equal(platformFromText("微信公众号"), "wechat");
  assert.equal(platformFromText("视频号"), "channels", "「视频号」不能被去掉「号」认成「视频」");
  assert.equal(platformFromText("抖音号"), "douyin");
  assert.equal(platformFromText("头条号"), "toutiao");
  assert.equal(platformFromText("APP"), "app");
  assert.equal(platformFromText("不限平台"), "");
  for (const name of ["人民日报", "新闻联播", "央视新闻", "西藏发布", "CCTV-13", ""]) assert.equal(platformFromText(name), undefined, name);
});

test("从 Excel 粘贴：几列顺序不限、表头跳过，也认「名称:uid」和单独的主页链接", () => {
  const excel = "平台\t账号名\t微博 uid\n微博\t人民日报\t2803301701\n微信公众号\t人民日报\t\n抖音号\t人民日报\t12345678\n\n";
  assert.deepEqual(plain(parsePastedAccounts(excel, "")), [
    { platform: "weibo", name: "人民日报", uid: "2803301701" },
    { platform: "wechat", name: "人民日报", uid: "" },
    { platform: "douyin", name: "人民日报", uid: "" },
  ]);
  // 没有平台列：带 uid 的算微博；列的顺序反过来、uid 用主页链接也行
  assert.deepEqual(plain(parsePastedAccounts("央视新闻\t2656274875\n西藏日报\t微博\thttps://weibo.com/u/1234567890\r\n", "")), [
    { platform: "weibo", name: "央视新闻", uid: "2656274875" },
    { platform: "weibo", name: "西藏日报", uid: "1234567890" },
  ]);
  // 以前多行文本框里的写法
  assert.deepEqual(plain(parsePastedAccounts("人民日报:2803301701\n新华视点：1699432410", "")), [
    { platform: "weibo", name: "人民日报", uid: "2803301701" },
    { platform: "weibo", name: "新华视点", uid: "1699432410" },
  ]);
  // 只有名称：用粘贴所在行的平台；「CCTV-13」这种带数字的名称不当 uid
  assert.deepEqual(plain(parsePastedAccounts("人民网\nCCTV-13", "")), [
    { platform: "", name: "人民网", uid: "" },
    { platform: "", name: "CCTV-13", uid: "" },
  ]);
  assert.deepEqual(plain(parsePastedAccounts("人民日报\n人民日报评论", "wechat")).map((r) => r.platform), ["wechat", "wechat"]);
  // 单独一条主页链接：只有 uid，账号名留空等人填；非微博的链接整行跳过
  assert.deepEqual(plain(parsePastedAccounts("https://weibo.com/u/2803301701\nhttps://www.people.com.cn/", "")), [{ platform: "weibo", name: "", uid: "2803301701" }]);
  assert.deepEqual(plain(parsePastedAccounts("不限\t人民网", "weibo")), [{ platform: "", name: "人民网", uid: "" }]);
  assert.equal(parsePastedAccounts(`微博\t${"长".repeat(60)}`, "")[0]?.name.length, 40, "账号名按上限截断");
});

test("保存前检查：没名称、重名的媒体，填了 uid 没填账号名的账号，超出上限的", () => {
  assert.deepEqual(mediaProblems([entry(), entry({ name: "新华社" })]), []);
  const problems = mediaProblems([
    entry(),
    entry({ name: "  " }),
    entry({ name: "人民日报" }),
    entry({ name: "新华社", accounts: [{ platform: "weibo", name: "", uid: "1699432410" }] }),
    entry({ name: "央视", aliases: Array.from({ length: 81 }, (_, i) => `名称${i}`), accounts: Array.from({ length: 51 }, (_, i) => ({ platform: "douyin" as const, name: `账号${i}` })) }),
  ]);
  assert.deepEqual(
    problems.map((p) => [p.index, p.kind]),
    [
      [1, "empty"],
      [2, "duplicate"],
      [3, "uidNoName"],
      [4, "tooMany"],
      [4, "tooMany"],
    ],
  );
  assert.match(problems[2]!.text, /「新华社」有 1 个微博账号填了 uid 没填账号名/);
});

test("服务端清理：同平台同名的账号合并（补上 uid），uid 可以填主页链接，账号名照样用来识别发布媒体", () => {
  const [m] = cleanMediaList([
    {
      name: "西藏日报",
      level: "regional",
      aliases: ["中国西藏新闻网"],
      accounts: [
        { platform: "weibo", name: "西藏日报" },
        { platform: "weibo", name: "西藏日报", uid: "https://weibo.com/u/1234567890?is_all=1" },
        { platform: "douyin", name: "西藏日报" },
        { platform: "douyin", name: "雪域新闻" },
        { platform: "weibo", name: "" },
      ],
    },
  ]);
  assert.deepEqual(m?.accounts, [
    { platform: "weibo", name: "西藏日报", uid: "1234567890" },
    { platform: "douyin", name: "西藏日报" },
    { platform: "douyin", name: "雪域新闻" },
  ]);
  assert.equal(matchMedia({ url: "https://www.douyin.com/video/1", author: "雪域新闻" }, [m!])?.name, "西藏日报", "非微博平台的账号名也参与识别");
});

test("「其它账号」表：存储和表格行互转，名称就是 uid 的显示成空，填了名称没填 uid 的留着", () => {
  const rows = weiboRowsOf([
    { uid: "2286092114", name: "西藏发布" },
    { uid: "1699432410", name: "1699432410" },
  ]);
  assert.deepEqual(plainW(rows), [
    { name: "西藏发布", uid: "2286092114" },
    { name: "", uid: "1699432410" },
  ]);
  assert.deepEqual(weiboRowsOf(undefined), []);
  assert.deepEqual(plainW(weiboRowsOf([null, { uid: 5585224321 }])), [
    { name: "", uid: "" },
    { name: "", uid: "5585224321" },
  ], "存的东西不规整也不报错");
  assert.deepEqual(weiboAccountsOfRows([newWeiboRow(" 西藏发布 ", "2286092114"), newWeiboRow("", ""), newWeiboRow("  ", ""), newWeiboRow("", "1699432410"), newWeiboRow("日喀则发布", "")]), [
    { uid: "2286092114", name: "西藏发布" },
    { uid: "1699432410", name: "" },
    { uid: "", name: "日喀则发布" },
  ]);
  assert.deepEqual(duplicateUidOf([{ uid: "1" }, { uid: "" }, { uid: "1" }, { uid: "" }, { uid: "2" }]), [0, 0, 1, 0, 0]);
});

test("「其它账号」粘贴：两列账号名和 uid、主页链接、以前的写法都认，明写了别的平台的行跳过", () => {
  const text = "账号名\tuid\n西藏发布\t2286092114\n拉萨发布\thttps://weibo.com/u/5585224321\n抖音\t西藏文旅\n林芝文旅:6543210987\n日喀则发布";
  assert.deepEqual(plainW(parsePastedWeibo(text)), [
    { name: "西藏发布", uid: "2286092114" },
    { name: "拉萨发布", uid: "5585224321" },
    { name: "林芝文旅", uid: "6543210987" },
    { name: "日喀则发布", uid: "" },
  ]);
});

test("微博账号信息源的服务端清理：uid 可以填主页链接，同一个 uid 只留一个，填了名称没填 uid 的报错", () => {
  const cfg = cleanSourceConfig("weibo_user", {
    fromMedia: true,
    accounts: [{ uid: "https://weibo.com/u/2286092114", name: "" }, { uid: "2286092114", name: "西藏发布" }, { uid: 5585224321, name: "拉萨发布" }, { uid: "", name: "" }, null],
  });
  assert.deepEqual(cfg.accounts, [
    { uid: "2286092114", name: "西藏发布" },
    { uid: "5585224321", name: "拉萨发布" },
  ]);
  assert.deepEqual(cleanSourceConfig("weibo_user", { accounts: [{ uid: "1699432410" }] }).accounts, [{ uid: "1699432410", name: "1699432410" }], "没填名称的用 uid 当名称");
  assert.throws(() => cleanSourceConfig("weibo_user", { accounts: [{ uid: "", name: "日喀则发布" }] }), /「日喀则发布」还没填 uid/);
  assert.throws(() => cleanSourceConfig("weibo_user", { accounts: [{ uid: "https://weibo.com/rmrb", name: "人民日报" }] }), /还没填 uid/, "个性域名的链接里没有 uid");
  assert.throws(() => cleanSourceConfig("weibo_user", { accounts: Array.from({ length: 101 }, (_, i) => ({ uid: String(1_000_000 + i) })) }), /最多 100 个/);
  assert.throws(() => cleanSourceConfig("weibo_user", { fromMedia: false, accounts: [] }), /至少填写一个/);
});
