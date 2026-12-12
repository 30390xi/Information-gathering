import { freshDb } from "./setup.ts";
import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { config } from "../src/server/config.ts";
import { createApp } from "../src/server/app.ts";
import type { FetchOptions, HttpClient, HttpResponse } from "../src/server/lib/http.ts";
import { checkWeiboAccount, isLoginRedirect, parseWeiboHome } from "../src/server/collect/search/weibo-account.ts";
import { executeSearch, setHttpForTest, setSearchRunnerForTest } from "../src/server/collect/search/index.ts";
import { getSource } from "../src/server/collect/sources.ts";
import { cookieStatus, normalizeCookieInput, recordWeiboCollect, saveWeiboCheck, setCookie } from "../src/server/settings.ts";
import { overview } from "../src/server/queries.ts";

beforeEach(() => {
  freshDb();
  config.adminPassword = "";
  setSearchRunnerForTest(null);
  setHttpForTest(null);
});

afterEach(() => setHttpForTest(null));

type Reply = { status?: number; body?: unknown; location?: string } | Error;

/** 假的 HTTP 客户端：按地址前缀返回预设的响应，记下请求过的地址 */
function fakeHttp(routes: Record<string, Reply>): HttpClient & { calls: string[] } {
  const calls: string[] = [];
  const raw = async (url: string, opts: FetchOptions = {}): Promise<HttpResponse> => {
    calls.push(url);
    const key = Object.keys(routes).find((k) => url.startsWith(k));
    const r = key ? routes[key]! : { status: 404, body: "not found" };
    if (r instanceof Error) throw r;
    assert.ok(String(opts.headers?.cookie ?? "").includes("SUB="), "请求要带 Cookie");
    const body = typeof r.body === "string" ? r.body : JSON.stringify(r.body ?? {});
    const headers = new Headers({ "content-type": typeof r.body === "string" ? "text/html" : "application/json" });
    if (r.location) headers.set("location", r.location);
    return { status: r.status ?? 200, url, headers, body, bytes: Buffer.from(body), contentType: headers.get("content-type")! };
  };
  return {
    calls,
    raw,
    text: raw,
    async json<T>(url: string, opts: FetchOptions = {}) {
      const response = await raw(url, opts);
      let data: T;
      try {
        data = JSON.parse(response.body) as T;
      } catch {
        throw new Error(`invalid JSON from ${url}: ${response.body.slice(0, 40)}`);
      }
      return { status: response.status, url, data, response };
    },
  };
}

const SEARCH_OK = { ok: 1, total_number: 1000, statuses: [{ mid: "1", mblogid: "Abc", text_raw: "九寨沟今天人很多，排队两小时", user: { idstr: "9", screen_name: "游客" }, created_at: "Sat Dec 05 10:00:00 +0800 2026" }] };
const HOME_LOGGED_IN = `<html><script>window.$CONFIG = {"serverTime":1796465697867,"user":{"id":7654321,"idstr":"7654321","screen_name":"景区舆情小号","pc_new":7}};</script></html>`;
const COOKIE = "SUB=_2A25abc; SUBP=0033Wr; ALF=1798000000; SSOLoginState=1795000000";

test("解析首页：新版 $CONFIG.user、老版 $CONFIG['nick']、登录页；识别跳转到登录页", () => {
  assert.deepEqual(parseWeiboHome(HOME_LOGGED_IN), { uid: "7654321", nickname: "景区舆情小号", loginPage: false });
  assert.deepEqual(parseWeiboHome(`<script>var $CONFIG = {}; $CONFIG['islogin'] = '1'; $CONFIG['uid'] = '1234567'; $CONFIG['nick'] = '老版小号';</script>`), { uid: "1234567", nickname: "老版小号", loginPage: false });
  assert.equal(parseWeiboHome(`<script>$CONFIG = {"serverTime":1,"isNormal":false,"loginHeader":{"poster":"x"}};</script>`).loginPage, true);
  assert.deepEqual(
    parseWeiboHome(`<script>$CONFIG = {"serverTime":1,"user":{"id":4063295645,"idstr":"4063295645","screen_name":"用户4063295645"},"loginHeader":{"poster":"x"}};</script>`),
    { uid: "4063295645", nickname: "用户4063295645", loginPage: false },
  );
  // JSON 不合法时在 $CONFIG 这一段里按字段找（转义的中文也能还原）
  assert.deepEqual(parseWeiboHome(`<script>$CONFIG = {"user":{"idstr":"42","screen_name":"\\u5c0f\\u53f7"}, bad: 1};</script>`), { uid: "42", nickname: "小号", loginPage: false });
  assert.deepEqual(parseWeiboHome("<html>没有配置</html>"), { uid: null, nickname: null, loginPage: false });
  assert.equal(isLoginRedirect("https://weibo.com/newlogin?url=https%3A%2F%2Fweibo.com%2F"), true);
  assert.equal(isLoginRedirect("https://passport.weibo.com/visitor/visitor?entry=miniblog"), true);
  assert.equal(isLoginRedirect("https://weibo.com/u/123"), false);
});

test("Cookie 里的时间：SSOLoginState 是登录时间，ALF 是预计到期；Cookie-Editor 导出的 SUB 到期时间取更早的", () => {
  const a = normalizeCookieInput("Cookie: SUB=_2A25x; ALF=02_1798000000; SSOLoginState=1795000000");
  assert.equal(a.loginAt, new Date(1795000000 * 1000).toISOString());
  assert.equal(a.expiresAt, new Date(1798000000 * 1000).toISOString(), "ALF 可能带「02_」前缀");
  const b = normalizeCookieInput(JSON.stringify([{ name: "SUB", value: "_2A25x", expirationDate: 1797000000.5 }, { name: "ALF", value: "1798000000" }]));
  assert.equal(b.expiresAt, new Date(1797000000 * 1000).toISOString());
  assert.equal(b.header, "SUB=_2A25x; ALF=1798000000");
  assert.deepEqual([normalizeCookieInput("SUB=x; ALF=abc; SSOLoginState=12").expiresAt, normalizeCookieInput("SUB=x; ALF=9999999999").expiresAt], [null, null], "不像时间的数字不当成时间");
});

test("测试连接：已登录（页面里有昵称）", async () => {
  const http = fakeHttp({ "https://weibo.com/ajax/statuses/search": { body: SEARCH_OK }, "https://weibo.com/": { body: HOME_LOGGED_IN } });
  const r = await checkWeiboAccount(http, COOKIE);
  assert.deepEqual(r, { ok: true, loggedIn: true, uid: "7654321", nickname: "景区舆情小号", searchCount: 1, error: null });
  assert.equal(http.calls.length, 2, "首页 + 一次搜索，够轻");
});

test("测试连接：已登录但页面里没有昵称，用分组接口拿 uid 再查昵称；跳到 /u/uid 时直接拿 uid", async () => {
  let http = fakeHttp({
    "https://weibo.com/ajax/feed/allGroups": { body: { groups: [{ group: [{ title: "全部关注", uid: "5550001" }] }] } },
    "https://weibo.com/ajax/profile/info?uid=5550001": { body: { ok: 1, data: { user: { screen_name: "九寨沟官方小号" } } } },
    "https://weibo.com/ajax/statuses/search": { body: SEARCH_OK },
    "https://weibo.com/": { body: "<html><script>window.$CONFIG = {\"serverTime\":1};</script></html>" },
  });
  let r = await checkWeiboAccount(http, COOKIE);
  assert.deepEqual([r.loggedIn, r.uid, r.nickname, r.ok], [true, "5550001", "九寨沟官方小号", true]);

  http = fakeHttp({
    "https://weibo.com/ajax/profile/info?uid=888": { body: { ok: 1, data: { user: { screen_name: "老版跳转" } } } },
    "https://weibo.com/ajax/statuses/search": { body: SEARCH_OK },
    "https://weibo.com/": { status: 302, location: "https://weibo.com/u/888/home" },
  });
  r = await checkWeiboAccount(http, COOKIE);
  assert.deepEqual([r.loggedIn, r.uid, r.nickname], [true, "888", "老版跳转"]);
  assert.ok(!http.calls.some((u) => u.includes("allGroups")), "已经知道 uid 就不用查分组");
});

test("测试连接：访客 Cookie 能搜但没登录；失效的 Cookie 搜不了；首页请求出错不影响可用性检查", async () => {
  let r = await checkWeiboAccount(
    fakeHttp({ "https://weibo.com/ajax/statuses/search": { body: SEARCH_OK }, "https://weibo.com/": { status: 302, location: "https://weibo.com/newlogin?url=https%3A%2F%2Fweibo.com%2F" } }),
    "SUB=_2AkMvisitor; SUBP=0033",
  );
  assert.deepEqual([r.ok, r.loggedIn, r.nickname], [true, false, null]);

  r = await checkWeiboAccount(
    fakeHttp({ "https://weibo.com/ajax/statuses/search": { body: { ok: -100, url: "https://weibo.com/login.php" } }, "https://weibo.com/": { status: 302, location: "https://passport.weibo.com/visitor/visitor?a=enter" } }),
    "SUB=_2A25expired",
  );
  assert.deepEqual([r.ok, r.loggedIn], [false, false]);
  assert.match(r.error!, /已失效.*重新登录/);

  r = await checkWeiboAccount(fakeHttp({ "https://weibo.com/ajax/statuses/search": { body: SEARCH_OK }, "https://weibo.com/": new Error("curl exit 28: timeout") }), COOKIE);
  assert.deepEqual([r.ok, r.loggedIn], [true, null]);
  assert.equal((await checkWeiboAccount(fakeHttp({}), "")).error, "还没有保存微博 Cookie");
});

test("接口：保存后测试、结果保存下来；换了 Cookie 作废；没配置时报错", async () => {
  const app = createApp({ serveWeb: false });
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await app.request(path, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, json: (await res.json()) as Record<string, unknown> };
  };
  assert.equal((await call("POST", "/api/settings/cookies/test")).status, 400);
  const saved = await call("PUT", "/api/settings/cookies", { weibo: COOKIE });
  const w0 = (saved.json as { weibo: { check: unknown; loginAt: string; expiresAt: string } }).weibo;
  assert.equal(w0.check, null);
  assert.equal(w0.expiresAt, new Date(1798000000 * 1000).toISOString());

  setHttpForTest(fakeHttp({ "https://weibo.com/ajax/statuses/search": { body: SEARCH_OK }, "https://weibo.com/": { body: HOME_LOGGED_IN } }));
  const tested = await call("POST", "/api/settings/cookies/test");
  const check = (tested.json as { weibo: { check: { ok: boolean; nickname: string; via: string } } }).weibo.check;
  assert.deepEqual([check.ok, check.nickname, check.via], [true, "景区舆情小号", "manual"]);
  assert.equal(((await call("GET", "/api/settings")).json as { cookies: { weibo: { check: { nickname: string } } } }).cookies.weibo.check.nickname, "景区舆情小号", "刷新页面后还能看到");
  await call("PUT", "/api/settings/cookies", { weibo: "SUB=_2A25new" });
  assert.equal(cookieStatus().weibo.check, null, "换了 Cookie，上次的结果作废");
  assert.equal(cookieStatus().weibo.expiresAt, null);
});

test("采集时发现失效会更新状态（网络错误不算），恢复后改回正常；总览带上账号状态", async () => {
  setCookie("weibo", COOKIE);
  saveWeiboCheck({ ok: true, loggedIn: true, uid: "7654321", nickname: "景区舆情小号", searchCount: 50, error: null, checkedAt: new Date().toISOString(), via: "manual" });
  recordWeiboCollect(false, "curl exit 28: Operation timed out");
  assert.equal(cookieStatus().weibo.check?.ok, true, "超时不是 Cookie 的问题");

  // 真实的采集路径：搜索接口要求登录
  setHttpForTest(fakeHttp({ "https://weibo.com/ajax/statuses/search": { body: { ok: -100, url: "https://weibo.com/login.php" } } }));
  await assert.rejects(executeSearch(getSource("weibo")!, "九寨沟", 20, () => undefined), /已失效/);
  let c = cookieStatus().weibo.check!;
  assert.deepEqual([c.ok, c.via, c.nickname], [false, "collect", "景区舆情小号"], "保留上次知道的账号");
  assert.match(c.error!, /重新登录/);
  assert.equal(overview().health.weibo?.check?.ok, false, "总览的运行状态里能看到");

  recordWeiboCollect(true);
  c = cookieStatus().weibo.check!;
  assert.deepEqual([c.ok, c.error], [true, null]);
  setCookie("weibo", "");
  assert.equal(overview().health.weibo, null, "没配置就不显示");
});
