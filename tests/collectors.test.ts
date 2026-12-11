import { freshDb } from "./setup.ts";
import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { all, closeDb, get, migrate, run, setSetting } from "../src/server/db.ts";
import { config } from "../src/server/config.ts";
import { createApp } from "../src/server/app.ts";
import { setSearchRunnerForTest } from "../src/server/collect/search/index.ts";
import { collectorSeenForSite, listCollectors, recordCollectorHeartbeat, touchCollector } from "../src/server/collect/collectors.ts";
import { getSource, sourceAvailability } from "../src/server/collect/sources.ts";
import { detectProblems, evaluateAlerts, openAlerts } from "../src/server/alerts/engine.ts";
import { createChannel, setPushFetchForTest, validateChannelInput } from "../src/server/brief/push.ts";
import { getAlertRules } from "../src/server/settings.ts";
import { collectorOverview, normalizeServerUrl } from "../src/server/routes/collector.ts";

const app = createApp({ serveWeb: false });
const H = 3_600_000;
const ID_A = "c-aaaaaaaaaaaaaaaaaaaa";
const ID_B = "c-bbbbbbbbbbbbbbbbbbbb";
let sent: string[] = [];

beforeEach(() => {
  freshDb();
  config.adminPassword = "";
  config.host = "127.0.0.1";
  setSearchRunnerForTest(async () => []);
  sent = [];
  setPushFetchForTest((async (_url: string | URL, init?: RequestInit) => {
    sent.push(String((JSON.parse(String(init!.body)) as { markdown?: { content: string } }).markdown?.content ?? "").split("\n")[0]!);
    return new Response(JSON.stringify({ errcode: 0 }), { status: 200 });
  }) as typeof fetch);
});

afterEach(() => {
  setPushFetchForTest(null);
  config.host = "127.0.0.1";
});

async function call(method: string, path: string, opts: { body?: unknown; headers?: Record<string, string> } = {}) {
  const res = await app.request(path, { method, headers: { "content-type": "application/json", ...(opts.headers ?? {}) }, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) });
  const text = await res.text();
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    /* 非 JSON */
  }
  return { status: res.status, json };
}

const kinds = (now = new Date()) => detectProblems(getAlertRules(), now).map((p) => `${p.kind}|${p.target}|${p.title}${p.quiet ? "|quiet" : ""}`);

test("升级到 v11：以前只记一台的采集器状态搬进采集器表，作为旧版采集器", () => {
  closeDb();
  migrate(10);
  const seen = "2026-12-10T08:00:00.000Z";
  setSetting("collector_last_seen", seen);
  setSetting("collector_status", { heartbeatAt: seen, intervalMinutes: 10, sites: { douyin: { ok: false, error: "登录已失效", at: seen } } });
  migrate();
  const [c] = listCollectors();
  assert.ok(c);
  assert.deepEqual([c.id, c.legacy, c.sites, c.heartbeatAt, c.intervalMinutes, c.siteStatus.douyin?.error], ["legacy", true, null, seen, 10, "登录已失效"]);
  assert.equal(get<{ n: number }>("SELECT COUNT(*) AS n FROM settings WHERE key IN ('collector_last_seen', 'collector_status')")!.n, 0);

  closeDb();
  migrate(10);
  migrate();
  assert.equal(listCollectors().length, 0, "从没连过采集器的，升级后也没有");
});

test("登记：带本机编号的各记各的；同一台电脑从旧版升级、重装换了编号时，旧的那条自动去掉", () => {
  touchCollector({ ip: "192.168.1.20" });
  touchCollector({ id: "c-old00000000000000000", name: "办公室电脑", ip: "192.168.1.20" });
  assert.deepEqual(listCollectors().map((c) => c.id).sort(), ["c-old00000000000000000"], "同一个 IP 来了新版，旧版那条去掉");
  recordCollectorHeartbeat({ collectorId: ID_A, name: "办公室电脑", os: "windows", version: "2.3.0", kind: "app", enabledSites: ["douyin", "xhs", "bogus"], intervalMinutes: 10, running: true, nextRunAt: "2026-12-11T10:00:00Z" }, { ip: "192.168.1.20", keyId: null });
  assert.deepEqual(listCollectors().map((c) => c.id).sort(), ["c-old00000000000000000", ID_A].sort(), "同名的还在联系：可能真开了两个，不删");
  run("DELETE FROM collectors WHERE id = ?", ID_A);
  run("UPDATE collectors SET last_seen_at = ?", new Date(Date.now() - 20 * 60_000).toISOString());
  recordCollectorHeartbeat({ collectorId: ID_A, name: "办公室电脑", os: "windows", version: "2.3.0", kind: "app", enabledSites: ["douyin", "xhs", "bogus"], intervalMinutes: 10, running: true, nextRunAt: "2026-12-11T10:00:00Z" }, { ip: "192.168.1.20", keyId: null });
  assert.deepEqual(listCollectors().map((c) => c.id), [ID_A], "同名同 IP、老的已经 15 分钟没联系（重装换了编号）：老的去掉");
  // 同一台电脑上两个同名的轮流联系：谁也不删谁
  touchCollector({ id: "c-twin0000000000000000", name: "办公室电脑", ip: "192.168.1.20" });
  touchCollector({ id: ID_A, name: "办公室电脑", ip: "192.168.1.20" });
  touchCollector({ id: "c-twin0000000000000000", name: "办公室电脑", ip: "192.168.1.20" });
  assert.equal(listCollectors().length, 2);
  run("DELETE FROM collectors WHERE id = ?", "c-twin0000000000000000");
  touchCollector({ id: ID_B, name: "办公室电脑", ip: "192.168.1.30", sites: "heimao,ctrip" });
  const list = listCollectors();
  assert.equal(list.length, 2, "别的 IP 上同名的不动");
  const a = list.find((c) => c.id === ID_A)!;
  assert.deepEqual([a.name, a.os, a.version, a.kind, a.sites, a.running, a.nextRunAt, a.online], ["办公室电脑", "windows", "2.3.0", "app", ["douyin", "xhs"], true, "2026-12-11T10:00:00.000Z", true]);
  assert.deepEqual(list.find((c) => c.id === ID_B)!.sites, ["ctrip", "heimao"], "按固定顺序");
  touchCollector({ id: ID_B });
  assert.deepEqual(listCollectors().find((c) => c.id === ID_B)!.sites, ["ctrip", "heimao"], "没传平台就不改");
  touchCollector({ id: ID_B, sites: "" });
  assert.deepEqual(listCollectors().find((c) => c.id === ID_B)!.sites, [], "传了空的 = 一个都不负责");
  touchCollector({ id: "短" });
  assert.ok(listCollectors().some((c) => c.id === "legacy"), "认不出的编号当旧版");
});

test("信息源可不可用、在线判断：按平台看负责它的采集器", () => {
  touchCollector({ id: ID_A, sites: ["douyin"], ip: "10.0.0.2" });
  assert.equal(collectorSeenForSite("douyin", 24 * H), true);
  assert.equal(collectorSeenForSite("xhs", 24 * H), false);
  assert.deepEqual([sourceAvailability(getSource("douyin")!).available, sourceAvailability(getSource("xhs")!).reason], [true, "本机采集器 24 小时内没有连接"]);
  touchCollector({});
  assert.equal(collectorSeenForSite("xhs", 24 * H), true, "旧版脚本负责全部平台");
  run("UPDATE collectors SET last_seen_at = ?", new Date(Date.now() - 25 * H).toISOString());
  assert.equal(collectorSeenForSite("douyin", 24 * H), false);
});

test("开放接口：取任务只给这台负责的平台，测试连接返回各平台的任务数并登记，心跳认请求头里的编号", async () => {
  await call("POST", "/api/projects", { body: { name: "九寨沟", keywords: ["九寨沟", "九寨沟+门票"] } });
  const pusher = (await call("POST", "/api/apikeys", { body: { name: "采集器", scopes: ["ingest"] } })).json.key as string;
  const reader = (await call("POST", "/api/apikeys", { body: { name: "只读", scopes: ["read"] } })).json.key as string;
  const auth = { authorization: `Bearer ${pusher}` };

  const all1 = (await call("GET", "/open/v1/collector/tasks", { headers: auth })).json.data as { site: string }[];
  assert.deepEqual(all1.map((t) => t.site), ["douyin", "xhs", "heimao"], "旧版脚本不带参数：全部");
  const mine = (await call("GET", `/open/v1/collector/tasks?collector=${ID_A}&name=${encodeURIComponent("办公室电脑")}&sites=xhs,heimao`, { headers: auth })).json.data as { site: string }[];
  assert.deepEqual(mine.map((t) => t.site), ["xhs", "heimao"]);
  assert.deepEqual((await call("GET", `/open/v1/collector/tasks?collector=${ID_A}&sites=`, { headers: auth })).json.data, [], "一个平台都没勾");

  const hello = await call("GET", `/open/v1/collector/hello?collector=${ID_B}&name=Mac&sites=douyin`, { headers: auth });
  assert.equal(hello.status, 200);
  const d = hello.json.data as { keyName: string; projects: number; tasks: number; sites: Record<string, number>; version: string };
  assert.deepEqual([d.keyName, d.projects, d.tasks, d.sites], ["采集器", 1, 3, { douyin: 2, xhs: 2, heimao: 2 }]);
  assert.match(d.version, /^\d+\.\d+\.\d+$/);
  assert.equal((await call("GET", "/open/v1/collector/hello", { headers: { authorization: `Bearer ${reader}` } })).status, 403);
  assert.equal((await call("GET", "/open/v1/collector/hello", { headers: { authorization: "Bearer yq_wrong" } })).status, 401);

  const hb = await call("POST", "/open/v1/collector/heartbeat", { headers: { ...auth, "x-collector-id": ID_B }, body: { intervalMinutes: 10, sites: { douyin: { ok: false, error: "出现验证码" } } } });
  assert.equal((hb.json.data as { collectorId: string }).collectorId, ID_B);
  const list = listCollectors();
  assert.deepEqual(list.map((c) => c.id).sort(), ["legacy", ID_A, ID_B].sort());
  const b = list.find((c) => c.id === ID_B)!;
  assert.deepEqual([b.name, b.sites, b.keyName, b.siteStatus.douyin?.error, b.ip], ["Mac", ["douyin"], "采集器", "出现验证码", ""], "测试里取不到对方地址，不记");

  // 采集器推送的内容：带编号的记在那一台上
  run("UPDATE collectors SET last_seen_at = ? WHERE id = ?", "2026-01-01T00:00:00.000Z", ID_A);
  const pushed = await call("POST", "/open/v1/ingest", { headers: { ...auth, "x-collector-id": ID_A }, body: { source: "xhs", query: "九寨沟", items: [{ title: "九寨沟游记", url: "https://www.xiaohongshu.com/explore/1" }] } });
  assert.equal(pushed.status, 200);
  assert.ok(listCollectors().find((c) => c.id === ID_A)!.lastSeenAt > "2026-12-01", "推送也算联系过");
});

test("预警：每台采集器分开报离线和平台登录失效；不负责、停用了的平台不报；移除了的静默关闭", async () => {
  createChannel(validateChannelInput({ name: "运维", type: "wecom", url: "https://qyapi.weixin.qq.com/x?key=1", alerts: true }));
  const now = Date.now();
  recordCollectorHeartbeat({ collectorId: ID_A, name: "办公室电脑", kind: "app", enabledSites: ["douyin", "xhs"], intervalMinutes: 10, sites: { douyin: { ok: false, error: "登录已失效" }, heimao: { ok: false, error: "出现验证码" } } }, { ip: "192.168.1.20" });
  recordCollectorHeartbeat({ collectorId: ID_B, name: "Mac", kind: "cli", enabledSites: ["heimao", "ctrip"], intervalMinutes: 10, sites: {} }, { ip: "192.168.1.30" });
  assert.deepEqual(kinds(), [`collector_site|${ID_A}:douyin|本机采集器「办公室电脑」：抖音登录已失效`], "黑猫投诉不归这台管，不报");
  const p = detectProblems(getAlertRules())[0]!;
  assert.match(p.detail, /打开「舆情采集器」窗口，点「抖音」后面的「登录」/, "桌面版的处理办法");

  run("UPDATE collectors SET heartbeat_at = ?, last_seen_at = ? WHERE id = ?", new Date(now - 2 * H).toISOString(), new Date(now - 2 * H).toISOString(), ID_B);
  const offline = detectProblems(getAlertRules()).find((x) => x.kind === "collector_offline")!;
  assert.deepEqual([offline.target, offline.title], [ID_B, "本机采集器「Mac」已离线"]);
  assert.match(offline.detail, /携程、黑猫投诉的舆情暂停更新，请检查那台电脑（Mac，192\.168\.1\.30）/);

  await evaluateAlerts(new Date(now));
  assert.deepEqual(sent.sort(), ["**舆情系统提醒：本机采集器「办公室电脑」：抖音登录已失效**", "**舆情系统预警：本机采集器「Mac」已离线**"].sort());

  // Mac 回来了：恢复消息带上名称
  recordCollectorHeartbeat({ collectorId: ID_B, intervalMinutes: 10 }, { ip: "192.168.1.30" });
  await evaluateAlerts(new Date(now + 60_000));
  assert.equal(sent[2], "**舆情系统已恢复：本机采集器「Mac」已重新连接**");

  // 抖音在信息源里停用了：不再报
  run("UPDATE sources SET enabled = 0 WHERE id = 'douyin'");
  assert.deepEqual(kinds(), []);
  run("UPDATE sources SET enabled = 1 WHERE id = 'douyin'");

  // 在后台把「办公室电脑」移除：开着的预警直接关掉，不发「已恢复」
  assert.equal((await call("DELETE", `/api/collectors/${ID_A}`)).status, 200);
  assert.equal((await call("DELETE", `/api/collectors/${ID_A}`)).status, 404);
  await evaluateAlerts(new Date(now + 120_000));
  assert.equal(sent.length, 3);
  assert.equal(openAlerts().length, 0);
  assert.deepEqual(all<{ status: string }>("SELECT status FROM alerts").map((r) => r.status), ["resolved", "resolved"]);

  // 负责的平台都停用了的采集器，离线也不报
  run("UPDATE collectors SET heartbeat_at = ?, last_seen_at = ? WHERE id = ?", new Date(now - 2 * H).toISOString(), new Date(now - 2 * H).toISOString(), ID_B);
  run("UPDATE sources SET enabled = 0 WHERE id IN ('heimao', 'ctrip')");
  assert.deepEqual(kinds(), []);
});

test("本机采集器页：平台分工（重复、没人管）、网络情况", async () => {
  touchCollector({ id: ID_A, name: "办公室电脑", sites: ["douyin", "xhs"], ip: "192.168.1.20" });
  touchCollector({ id: ID_B, name: "Mac", sites: ["douyin", "heimao"], ip: "192.168.1.30" });
  let o = collectorOverview();
  assert.deepEqual(o.enabledSites, ["douyin", "xhs", "ctrip", "heimao"]);
  assert.deepEqual(o.overlaps.map((x) => x.site), ["douyin"], "抖音两台都在采");
  assert.deepEqual(o.overlaps[0]!.names.slice().sort(), ["Mac", "办公室电脑"].sort());
  assert.deepEqual(o.uncovered, ["ctrip"]);
  assert.equal(o.network.lanReachable, false, "默认只监听 127.0.0.1");
  config.host = "0.0.0.0";
  o = collectorOverview();
  assert.equal(o.network.lanReachable, true);
  assert.ok(o.network.lanUrls.every((u) => /^http:\/\/\d+\.\d+\.\d+\.\d+:\d+$/.test(u)));
  assert.equal(o.runtime.status === "idle" || o.runtime.status === "ready", true);
  const viaApi = await call("GET", "/api/collectors");
  assert.equal((viaApi.json.collectors as unknown[]).length, 2);
});

test("采集器地址的写法：补 http://，去掉 #/页面、参数和末尾斜杠，保留子路径", () => {
  assert.equal(normalizeServerUrl("192.168.1.10:8788"), "http://192.168.1.10:8788");
  assert.equal(normalizeServerUrl(" http://192.168.1.10:8788/#/settings/collector "), "http://192.168.1.10:8788");
  assert.equal(normalizeServerUrl("https://yq.example.com/yuqing/index.html?x=1"), "https://yq.example.com/yuqing");
  assert.equal(normalizeServerUrl("http://"), "");
  assert.equal(normalizeServerUrl(""), "");
});
