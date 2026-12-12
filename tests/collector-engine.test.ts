import { freshDb } from "./setup.ts";
import { after, afterEach, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serve, type ServerType } from "@hono/node-server";
import { config } from "../src/server/config.ts";
import { createApp } from "../src/server/app.ts";
import { all } from "../src/server/db.ts";
import { listCollectors } from "../src/server/collect/collectors.ts";
import { setSearchRunnerForTest } from "../src/server/collect/search/index.ts";
// @ts-expect-error 纯 JS 脚本，没有类型声明
import * as engineModule from "../scripts/local-collector.mjs";

type Item = { url: string; title: string; platform: string; siteName: string };
type Lane = { state: string; done: number; total: number; error: string | null };
type Engine = {
  configure: (p: Record<string, unknown>) => Record<string, unknown>;
  getConfig: () => { collectorId: string; sites: string[]; server: string };
  runOnce: (o?: { sites?: string[] }) => Promise<{ searches: number; items: number; inserted: number; failed: number }>;
  stopRound: () => boolean;
  login: (site: string, o?: { onOpen?: () => void }) => Promise<void>;
  testConnection: (o?: { server?: string; apiKey?: string }) => Promise<{ ok: boolean; message: string; info?: Record<string, unknown> }>;
  normalizeServerUrl: (v: string) => string;
  startService: (o: Record<string, unknown>) => void;
  stopService: () => void;
  runNow: (o?: { sites?: string[] }) => void;
  state: { running: boolean; lastRound: { stopped: boolean; sites: Record<string, Lane> } | null };
  schedule: { nextRunAt: string | null; lastRunAt: string | null; paused: boolean };
  siteStatuses: () => Record<string, { ok: boolean; error: string | null }>;
  busySites: () => Record<string, string>;
  __test: {
    setDelayScale: (v: number) => void;
    setFakeBrowser: (h: Record<string, unknown> | null) => void;
    siteProfileDir: (site: string) => string;
    launchTarget: () => Record<string, unknown>;
    launchErrorText: (e: unknown) => string;
    expandPath: (p: string) => string;
  };
};
const engine = engineModule as unknown as Engine;

const app = createApp({ serveWeb: false });
let server: ServerType;
let base = "";
let home = "";
let key = "";

before(async () => {
  server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" });
  await new Promise<void>((r) => server.once("listening", () => r()));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  engine.__test.setDelayScale(0.001);
});

after(async () => {
  engine.__test.setFakeBrowser(null);
  engine.__test.setDelayScale(1);
  await new Promise<void>((r) => server.close(() => r()));
});

async function call(method: string, path: string, body?: unknown) {
  const res = await app.request(path, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  return (await res.json()) as Record<string, unknown>;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** 模拟的浏览器：记下每个平台什么时候开、什么时候关，同时开着几个 */
let active = 0;
let maxActive = 0;
let opened: string[] = [];
let fakeContexts: { close: () => Promise<void> }[] = [];
/** 模拟用户关掉所有浏览器窗口（登录窗口也关） */
async function closeAllFakes() {
  for (const c of fakeContexts) await c.close();
}
function fakeBrowser(search: Record<string, (page: unknown, q: string) => Promise<Item[]>>) {
  engine.__test.setFakeBrowser({
    openContext: async (site: string) => {
      opened.push(site);
      active += 1;
      maxActive = Math.max(maxActive, active);
      const closeFns: (() => void)[] = [];
      let closed = false;
      const page = { goto: async () => undefined };
      const ctx = {
        pages: () => [page],
        newPage: async () => page,
        on: (ev: string, fn: () => void) => {
          if (ev === "close") closeFns.push(fn);
        },
        close: async () => {
          if (closed) return;
          closed = true;
          active -= 1;
          for (const fn of closeFns) fn();
        },
      };
      fakeContexts.push(ctx);
      return ctx;
    },
    search,
  });
}

const item = (site: string, q: string, n = 1): Item => ({ url: `https://example-${site}.com/${encodeURIComponent(q)}/${n}`, title: `${q} 的内容 ${n}`, platform: site === "xhs" ? "xhs" : site === "heimao" ? "complaint" : "douyin", siteName: site });
const blocked = (msg: string) => Object.assign(new Error(msg), { blocked: true });

beforeEach(async () => {
  freshDb();
  config.adminPassword = "";
  setSearchRunnerForTest(async () => []);
  active = 0;
  maxActive = 0;
  opened = [];
  fakeContexts = [];
  home = mkdtempSync(join(tmpdir(), "yq-engine-"));
  await call("POST", "/api/projects", { name: "九寨沟", keywords: ["九寨沟", "九寨沟+门票"] });
  key = (await call("POST", "/api/apikeys", { name: "采集器", scopes: ["ingest"] })).key as string;
  engine.configure({ server: base, apiKey: key, home, kind: "cli", name: "测试电脑", sites: null, parallel: 4, intervalHours: 5 });
});

afterEach(() => {
  engine.stopService();
  rmSync(home, { recursive: true, force: true });
});

test("一轮采集：几个平台同时采（各开各的浏览器），平台内一个接一个；被拦下的平台单独停下，别的照常推送入库", async () => {
  const perSite: Record<string, number> = {};
  const seq = async (site: string, q: string) => {
    perSite[site] = (perSite[site] ?? 0) + 1;
    assert.equal(perSite[site], 1, `${site} 同时只开一个页面`);
    await sleep(40);
    perSite[site] -= 1;
    return [item(site, q)];
  };
  fakeBrowser({
    douyin: (_p, q) => seq("douyin", q),
    xhs: (_p, q) => seq("xhs", q),
    heimao: async () => {
      throw blocked("出现验证码");
    },
  });
  const summary = await engine.runOnce();
  assert.deepEqual([summary.searches, summary.items, summary.inserted, summary.failed], [4, 4, 4, 1]);
  assert.equal(maxActive, 3, "抖音、小红书、黑猫投诉三个浏览器同时开着");
  assert.equal(active, 0, "都关掉了");
  assert.deepEqual(opened.slice().sort(), ["douyin", "heimao", "xhs"]);
  const lanes = engine.state.lastRound!.sites;
  assert.deepEqual([lanes.douyin!.state, lanes.douyin!.done, lanes.douyin!.total, lanes.heimao!.state, lanes.heimao!.error], ["done", 2, 2, "blocked", "出现验证码"]);
  assert.equal(engine.siteStatuses().heimao!.ok, false);
  assert.equal(all("SELECT id FROM mentions").length, 4, "推送入库了");
  // 一轮结束发心跳：舆情系统登记了这台电脑和黑猫投诉的状态
  const [c] = listCollectors();
  assert.deepEqual([c!.id, c!.name, c!.kind, c!.sites, c!.siteStatus.heimao?.error], [engine.getConfig().collectorId, "测试电脑", "cli", ["douyin", "xhs", "ctrip", "heimao"], "出现验证码"], "新版明确报上负责的平台（以后加了新平台，旧采集器不会被当成负责它）");
  assert.match(engine.getConfig().collectorId, /^c-[0-9a-f]{20}$/);
  assert.equal(readFileSync(join(home, "collector-id"), "utf8"), engine.getConfig().collectorId, "本机编号存在数据目录里");

  // 只能一个平台一个平台来
  maxActive = 0;
  engine.configure({ parallel: 1 });
  await engine.runOnce();
  assert.equal(maxActive, 1);
});

test("这台电脑只负责勾选的平台：取任务时告诉舆情系统，只开这几个平台的浏览器；也可以只试采一个平台", async () => {
  fakeBrowser({ douyin: async (_p, q) => [item("douyin", q)], xhs: async (_p, q) => [item("xhs", q)], heimao: async (_p, q) => [item("heimao", q)] });
  engine.configure({ sites: ["xhs", "heimao"] });
  await engine.runOnce();
  assert.deepEqual(opened.slice().sort(), ["heimao", "xhs"]);
  assert.deepEqual(listCollectors()[0]!.sites, ["xhs", "heimao"]);
  opened = [];
  await engine.runOnce({ sites: ["heimao"] });
  assert.deepEqual(opened, ["heimao"]);
  engine.configure({ sites: [] });
  opened = [];
  const s = await engine.runOnce();
  assert.deepEqual([opened, s.searches], [[], 0], "一个都没勾就什么都不做");
});

test("停止本轮：正在采集的浏览器马上关掉；登录窗口开着的平台本轮跳过，正在采集的平台不能打开登录窗口", async () => {
  let release: () => void = () => undefined;
  fakeBrowser({
    douyin: async (_p, q) => {
      await new Promise<void>((r) => {
        release = r;
        setTimeout(r, 5000);
      });
      return [item("douyin", q)];
    },
    xhs: async (_p, q) => [item("xhs", q)],
    heimao: async (_p, q) => [item("heimao", q)],
  });
  engine.configure({ sites: ["douyin"] });
  const running = engine.runOnce();
  await sleep(50);
  await assert.rejects(engine.login("douyin"), /抖音正在采集/);
  assert.equal(engine.stopRound(), true);
  release();
  await running;
  assert.equal(engine.state.lastRound!.stopped, true);
  assert.equal(active, 0);

  // 登录窗口开着：本轮跳过这个平台
  engine.configure({ sites: ["xhs", "heimao"] });
  let openedLogin = false;
  const loginDone = engine.login("xhs", { onOpen: () => (openedLogin = true) });
  await sleep(20);
  assert.equal(openedLogin, true);
  assert.equal(engine.busySites().xhs, "login");
  await assert.rejects(engine.login("xhs"), /窗口已经开着/);
  await engine.runOnce();
  assert.deepEqual([engine.state.lastRound!.sites.xhs!.state, engine.state.lastRound!.sites.heimao!.state], ["skipped", "done"]);
  // 关掉登录窗口：登录结束，这个平台又能采了
  await closeAllFakes();
  await loginDone;
  assert.equal(engine.busySites().xhs, undefined);
});

test("测试连接：地址、密钥、权限、网络各种情况给出能看懂的原因", async () => {
  const ok = await engine.testConnection();
  assert.equal(ok.ok, true);
  assert.match(ok.message, /^已连接「舆情系统」（版本 [\d.]+，密钥「采集器」），本机负责的平台有 6 个采集任务$/);
  assert.match((await engine.testConnection({ apiKey: "yq_wrong_key_123456" })).message, /接入密钥不对/);
  const reader = (await call("POST", "/api/apikeys", { name: "只读", scopes: ["read"] })).key as string;
  assert.match((await engine.testConnection({ apiKey: reader })).message, /没有「推送」权限/);
  assert.match((await engine.testConnection({ server: "" })).message, /请填写舆情系统的地址/);
  // 端口上没有程序
  const closed = createServer();
  await new Promise<void>((r) => closed.listen(0, "127.0.0.1", () => r()));
  const port = (closed.address() as { port: number }).port;
  await new Promise<void>((r) => closed.close(() => r()));
  assert.match((await engine.testConnection({ server: `127.0.0.1:${port}` })).message, /拒绝连接：舆情系统没在运行，或者只允许本机访问/);
  // 别的网站（返回网页）
  const other: Server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end("<html>hello</html>");
  });
  await new Promise<void>((r) => other.listen(0, "127.0.0.1", () => r()));
  try {
    assert.match((await engine.testConnection({ server: `http://127.0.0.1:${(other.address() as { port: number }).port}` })).message, /这个地址不是舆情系统/);
  } finally {
    await new Promise<void>((r) => other.close(() => r()));
  }
  // 旧版舆情系统没有测试接口：用取任务的接口试
  const legacy: Server = createServer((req, res) => {
    res.writeHead(req.url?.startsWith("/open/v1/collector/tasks") ? 200 : 404, { "content-type": "application/json" });
    res.end(JSON.stringify(req.url?.startsWith("/open/v1/collector/tasks") ? { data: [{ site: "douyin" }] } : { error: { code: "not_found", message: "接口不存在" } }));
  });
  await new Promise<void>((r) => legacy.listen(0, "127.0.0.1", () => r()));
  try {
    const r = await engine.testConnection({ server: `http://127.0.0.1:${(legacy.address() as { port: number }).port}` });
    assert.deepEqual([r.ok, r.message], [true, "已连接（舆情系统版本较旧，建议升级）：目前有 1 个采集任务"]);
  } finally {
    await new Promise<void>((r) => legacy.close(() => r()));
  }
});

test("地址写法、各平台各用一个浏览器资料目录（旧版共用的登录状态复制过来，缓存不要）、找不到浏览器的提示", () => {
  assert.equal(engine.normalizeServerUrl("192.168.1.10:8788/"), "http://192.168.1.10:8788");
  assert.equal(engine.normalizeServerUrl("https://yq.example.com/sub/#/x"), "https://yq.example.com/sub");
  assert.equal(engine.normalizeServerUrl("   "), "");

  // 旧版：数据目录本身就是浏览器资料（所有平台共用）
  writeFileSync(join(home, "Local State"), "{}");
  mkdirSync(join(home, "Default", "Network"), { recursive: true });
  mkdirSync(join(home, "Default", "Cache"), { recursive: true });
  writeFileSync(join(home, "Default", "Network", "Cookies"), "cookie-db");
  writeFileSync(join(home, "Default", "Cache", "big"), "cache");
  writeFileSync(join(home, "collector-id"), "c-0123456789abcdef0123");
  try {
    symlinkSync("host-123", join(home, "SingletonLock"));
  } catch {
    /* Windows 上建不了符号链接也没关系 */
  }
  const dir = engine.__test.siteProfileDir("douyin");
  assert.equal(dir, join(home, "browser", "douyin"));
  assert.equal(readFileSync(join(dir, "Default", "Network", "Cookies"), "utf8"), "cookie-db", "登录状态复制过来了");
  assert.equal(existsSync(join(dir, "Default", "Cache")), false, "缓存不复制");
  assert.equal(existsSync(join(dir, "collector-id")), false, "采集器自己的文件不复制");
  assert.equal(existsSync(join(dir, "browser")), false, "不会复制到自己里面");
  assert.throws(() => lstatSync(join(dir, "SingletonLock")));
  writeFileSync(join(dir, "Default", "Network", "Cookies"), "logged-in-again");
  engine.__test.siteProfileDir("douyin");
  assert.equal(readFileSync(join(dir, "Default", "Network", "Cookies"), "utf8"), "logged-in-again", "已经有了就不再复制");

  engine.configure({ browser: "auto", executablePath: "" });
  const t = (() => {
    try {
      return engine.__test.launchTarget();
    } catch (err) {
      return { error: (err as Error).message };
    }
  })();
  if ("error" in t) assert.match(String(t.error), /没找到 Chrome 或 Edge/);
  else assert.ok(t.executablePath, "这台电脑上有浏览器时用找到的");
  engine.configure({ executablePath: "/opt/chrome/chrome" });
  assert.deepEqual(engine.__test.launchTarget(), { executablePath: "/opt/chrome/chrome" });
  engine.configure({ executablePath: "", browser: "msedge" });
  assert.match(engine.__test.launchErrorText(new Error("browserType.launchPersistentContext: Chromium distribution 'msedge' is not found at /opt/microsoft/msedge/msedge")), /没找到 Edge/);
  assert.match(engine.__test.launchErrorText(new Error("Failed to create a ProcessSingleton for your profile directory")), /浏览器资料正被别的窗口占用/);
  engine.configure({ browser: "auto" });
  assert.equal(engine.__test.expandPath("%NO_SUCH_VAR_X%\\Google\\chrome.exe"), "", "环境变量不存在时不拼出半截路径");
});

test("定时采集：按上一轮的时间排下一轮；手动只采一个平台不打乱原来的计划；暂停后定时的不跑", async () => {
  fakeBrowser({ douyin: async (_p, q) => [item("douyin", q)], xhs: async (_p, q) => [item("xhs", q)], heimao: async (_p, q) => [item("heimao", q)] });
  const last = new Date(Date.now() - 3_600_000).toISOString();
  engine.startService({ lastRunAt: last, firstDelayMs: 60_000 });
  const planned = Date.parse(engine.schedule.nextRunAt!);
  assert.ok(Math.abs(planned - (Date.parse(last) + 5 * 3_600_000)) < 2000, "上一轮 + 5 小时");
  engine.runNow({ sites: ["douyin"] });
  assert.throws(() => engine.runNow(), /正在采集/);
  while (engine.state.running) await sleep(10);
  await sleep(10);
  assert.ok(Math.abs(Date.parse(engine.schedule.nextRunAt!) - planned) < 2000, "原计划不变");
  assert.equal(engine.schedule.lastRunAt, last);
  engine.runNow();
  while (engine.state.running) await sleep(10);
  await sleep(10);
  assert.ok(Date.parse(engine.schedule.lastRunAt!) > Date.parse(last), "整轮跑完记下时间");
  assert.ok(Date.parse(engine.schedule.nextRunAt!) > Date.now() + 4 * 3_600_000, "下一轮约 5 小时后");
  // 取不到任务（舆情系统重启、网络断了）：15 分钟后再试，不算一轮
  const lastOk = engine.schedule.lastRunAt;
  engine.configure({ apiKey: "yq_wrong_key_000000" });
  engine.runNow();
  while (engine.state.running) await sleep(10);
  await sleep(10);
  const retryIn = Date.parse(engine.schedule.nextRunAt!) - Date.now();
  assert.ok(retryIn > 14 * 60_000 && retryIn <= 15 * 60_000, `15 分钟后重试（${retryIn}）`);
  assert.equal(engine.schedule.lastRunAt, lastOk);
  engine.stopService();
  assert.equal(engine.schedule.nextRunAt, null);
});
