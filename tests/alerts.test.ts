import { freshDb } from "./setup.ts";
import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { all, run, setSetting } from "../src/server/db.ts";
import { config } from "../src/server/config.ts";
import { createApp } from "../src/server/app.ts";
import { alertMessage, detectProblems, evaluateAlerts, openAlerts, toAlertView } from "../src/server/alerts/engine.ts";
import { createChannel, setPushFetchForTest, updateChannel, validateChannelInput } from "../src/server/brief/push.ts";
import { recordSourceResult } from "../src/server/collect/sources.ts";
import { listCollectors, recordCollectorHeartbeat, touchCollector } from "../src/server/collect/collectors.ts";
import { getAlertRules, saveWeiboCheck, setCookie, updateAlertRules, updateBriefSchedule } from "../src/server/settings.ts";
import { overview } from "../src/server/queries.ts";
import type { AlertView, WeiboCheck } from "../src/shared/types.ts";

type Sent = { url: string; headers: Record<string, string>; body: Record<string, unknown>; raw: string };
let sent: Sent[] = [];

beforeEach(() => {
  freshDb();
  config.adminPassword = "";
  sent = [];
  setPushFetchForTest((async (url: string | URL, init?: RequestInit) => {
    sent.push({ url: String(url), headers: init!.headers as Record<string, string>, body: JSON.parse(String(init!.body)) as Record<string, unknown>, raw: String(init!.body) });
    return new Response(JSON.stringify({ errcode: 0, errmsg: "ok", code: 0 }), { status: 200 });
  }) as typeof fetch);
});

afterEach(() => setPushFetchForTest(null));

const H = 3_600_000;
const check = (ok: boolean, extra: Partial<WeiboCheck> = {}): WeiboCheck => ({ ok, loggedIn: true, uid: "1", nickname: "小号", searchCount: ok ? 30 : null, error: ok ? null : "微博 Cookie 已失效（接口要求重新登录），请重新粘贴", checkedAt: new Date().toISOString(), via: "collect", ...extra });
const wecom = (alerts = true, name = "运维群") => createChannel(validateChannelInput({ name, type: "wecom", url: `https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=${name}`, alerts }));
const titles = () => sent.map((s) => String((s.body.markdown as { content: string } | undefined)?.content ?? s.body.msg_type ?? "").split("\n")[0]);
const kinds = (now = new Date()) => detectProblems(getAlertRules(), now).map((p) => `${p.kind}:${p.level}${p.quiet ? ":quiet" : ""}`);

test("规则：默认值与修改（数字夹在范围内）", () => {
  assert.deepEqual(getAlertRules(), { weibo: { enabled: true, expiringDays: 3 }, sources: { enabled: true, streak: 3 }, collector: { enabled: true, minutes: 30, sites: true }, notifyRecovery: true, repeatHours: 24 });
  const r = updateAlertRules({ sources: { streak: 999 }, collector: { minutes: 1, sites: false }, repeatHours: 0 });
  assert.deepEqual([r.sources.streak, r.collector.minutes, r.collector.sites, r.repeatHours, r.weibo.enabled], [50, 10, false, 0, true]);
});

test("检测：微博 Cookie 失效、快到期、已过期", () => {
  const now = Math.floor(Date.now() / 1000);
  setCookie("weibo", `SUB=_2A25x; ALF=${now + 2 * 86400}`);
  assert.deepEqual(kinds(), ["weibo_expiring:warning"], "3 天内到期提醒");
  updateAlertRules({ weibo: { expiringDays: 0 } });
  assert.deepEqual(kinds(), [], "设成 0 不提醒");
  saveWeiboCheck(check(false));
  assert.deepEqual(kinds(), ["weibo_invalid:critical"]);
  setCookie("weibo", `SUB=_2A25x; ALF=${now - 3600}`);
  assert.deepEqual(kinds(), ["weibo_expiring:critical"], "已过期");
  setCookie("weibo", "");
  assert.deepEqual(kinds(), [], "没配置就不检查");
});

test("检测：信息源连续失败达到次数；停用的不算；微博 Cookie 失效时微博源的报错不重复推送", () => {
  for (let i = 0; i < 2; i += 1) recordSourceResult("so360", "failed", "HTTP 503", 0);
  assert.deepEqual(kinds(), []);
  recordSourceResult("so360", "failed", "HTTP 503", 0);
  const p = detectProblems(getAlertRules());
  assert.deepEqual(p.map((x) => [x.kind, x.target, x.title]), [["source_failing", "so360", "信息源「360 新闻」连续失败 3 次"]]);
  assert.match(p[0]!.detail, /HTTP 503/);
  recordSourceResult("so360", "ok", null, 10);
  assert.deepEqual(kinds(), [], "成功一次就清零");
  run("UPDATE sources SET enabled = 0 WHERE id = 'bili'");
  for (let i = 0; i < 5; i += 1) recordSourceResult("bili", "failed", "x", 0);
  assert.deepEqual(kinds(), []);
  setCookie("weibo", "SUB=_2A25x");
  saveWeiboCheck(check(false));
  for (let i = 0; i < 3; i += 1) recordSourceResult("weibo", "failed", "微博 Cookie 已失效", 0);
  assert.deepEqual(kinds(), ["weibo_invalid:critical", "source_failing:warning:quiet"]);
});

test("检测：本机采集器离线（有心跳 30 分钟、旧版没心跳 12 小时）与平台登录失效", () => {
  const now = Date.now();
  assert.deepEqual(kinds(), [], "从没连过采集器的不检查");
  // 旧版脚本（没有本机编号）只在取任务时联系
  touchCollector({}, new Date(now - 6 * H).toISOString());
  assert.deepEqual(kinds(), [], "旧版采集器 5 小时取一次任务，6 小时不算离线");
  run("UPDATE collectors SET last_seen_at = ?", new Date(now - 13 * H).toISOString());
  assert.deepEqual(kinds(), ["collector_offline:critical"]);
  const legacyOffline = detectProblems(getAlertRules())[0]!;
  assert.match(legacyOffline.detail, /旧版采集器没有心跳/);
  assert.deepEqual([legacyOffline.target, legacyOffline.title], ["", "本机采集器已离线"], "旧版沿用老的 target 和标题，升级前开着的预警接得上");

  recordCollectorHeartbeat({ intervalMinutes: 10, sites: { douyin: { ok: false, error: "登录已失效" }, xhs: { ok: true } } });
  const legacy = listCollectors()[0]!;
  assert.equal(legacy.lastSeenAt, legacy.heartbeatAt, "心跳也算连接");
  const p = detectProblems(getAlertRules());
  assert.deepEqual(p.map((x) => [x.kind, x.target, x.title]), [["collector_site", "douyin", "本机采集器：抖音登录已失效"]]);
  assert.deepEqual(kinds(new Date(now + 25 * 60_000)), ["collector_site:warning"], "25 分钟没心跳还不算离线");
  assert.deepEqual(kinds(new Date(now + 40 * 60_000)), ["collector_offline:critical", "collector_site:warning:quiet"], "离线时平台状态不新报也不算恢复");
  run("UPDATE sources SET enabled = 0 WHERE id IN ('douyin', 'xhs', 'heimao', 'ctrip')");
  assert.deepEqual(kinds(new Date(now + 40 * 60_000)), [], "不用采集器了就不检查");
});

test("预警的一生：出现推送一次、不重复、到点再提醒、恢复后通知；只发给勾选了系统预警的渠道", async () => {
  updateBriefSchedule({ siteUrl: "http://10.0.0.8:8788" });
  wecom(true, "运维群");
  wecom(false, "管理层群");
  setCookie("weibo", "SUB=_2A25x");
  saveWeiboCheck(check(false));
  const t0 = new Date();
  await evaluateAlerts(t0);
  assert.equal(sent.length, 1, "只发给运维群");
  assert.ok(sent[0]!.url.includes("key=运维群"));
  const msg = (sent[0]!.body.markdown as { content: string }).content;
  assert.ok(msg.startsWith("**舆情系统预警：微博 Cookie 已失效**"), msg);
  assert.ok(msg.includes("[去处理](http://10.0.0.8:8788/#/settings/accounts)"));
  await evaluateAlerts(new Date(t0.getTime() + H));
  assert.equal(sent.length, 1, "一小时后还没好，不重复发");
  await evaluateAlerts(new Date(t0.getTime() + 25 * H));
  assert.equal(sent.length, 2);
  assert.match(titles()[1]!, /舆情系统预警：微博 Cookie 已失效/);
  assert.match((sent[1]!.body.markdown as { content: string }).content, /已持续 25 小时，还没有恢复/);
  assert.equal(openAlerts()[0]!.notifyCount, 2);

  saveWeiboCheck(check(true));
  await evaluateAlerts(new Date(t0.getTime() + 26 * H));
  assert.equal(sent.length, 3);
  assert.match(titles()[2]!, /舆情系统已恢复：微博 Cookie 已恢复正常/);
  assert.equal(openAlerts().length, 0);
  const history = all<{ status: string; resolved_at: string | null }>("SELECT status, resolved_at FROM alerts");
  assert.deepEqual(history.map((h) => h.status), ["resolved"]);
});

test("升级时再推送；没有渠道时先记下、加了渠道补发；规则关掉或 Cookie 清除时静默关闭", async () => {
  const now = Math.floor(Date.now() / 1000);
  setCookie("weibo", `SUB=_2A25x; ALF=${now + 2 * 86400}`);
  await evaluateAlerts();
  assert.equal(sent.length, 0, "没有渠道");
  assert.equal(openAlerts().length, 1, "但预警记下了，后台能看到");
  const ch = wecom(true);
  await evaluateAlerts();
  assert.equal(sent.length, 1, "加了渠道后补发");
  assert.match(titles()[0]!, /舆情系统提醒：微博 Cookie 将在 2 天后到期/);

  // 从「快到期」变成「已过期」：升级为预警，立即再推送
  setSetting("cookies", { weibo: { ...(all<{ value: string }>("SELECT value FROM settings WHERE key = 'cookies'").map((r) => JSON.parse(r.value) as { weibo: Record<string, unknown> })[0]!.weibo), expiresAt: new Date(Date.now() - 60_000).toISOString() } });
  await evaluateAlerts();
  assert.equal(sent.length, 2);
  assert.match(titles()[1]!, /舆情系统预警：微博 Cookie 已过期/);
  assert.equal(openAlerts()[0]!.level, "critical");

  // 清除 Cookie：不发「已恢复」
  setCookie("weibo", "");
  await evaluateAlerts();
  assert.equal(sent.length, 2);
  assert.equal(openAlerts().length, 0);

  // 关掉规则：未恢复的直接关闭，也不发
  for (let i = 0; i < 3; i += 1) recordSourceResult("so360", "failed", "HTTP 503", 0);
  await evaluateAlerts();
  assert.equal(sent.length, 3);
  updateAlertRules({ sources: { enabled: false } });
  await evaluateAlerts();
  assert.equal(sent.length, 3);
  assert.equal(openAlerts().length, 0);

  // 渠道取消勾选系统预警后不再收到
  updateAlertRules({ sources: { enabled: true } });
  updateChannel(ch.id, validateChannelInput({ alerts: false, periods: ["daily"] }, ch));
  await evaluateAlerts();
  assert.equal(sent.length, 3);
});

test("采集器离线时，平台登录失效的预警保持原样，不会误报「已恢复」", async () => {
  wecom(true);
  const now = Date.now();
  recordCollectorHeartbeat({ intervalMinutes: 10, sites: { xhs: { ok: false, error: "出现验证码" } } });
  await evaluateAlerts(new Date(now));
  assert.match(titles()[0]!, /舆情系统提醒：本机采集器：小红书出现验证码/);
  await evaluateAlerts(new Date(now + 2 * H));
  assert.equal(sent.length, 2);
  assert.match(titles()[1]!, /舆情系统预警：本机采集器已离线/);
  assert.deepEqual(openAlerts().map((a) => a.kind).sort(), ["collector_offline", "collector_site"]);
  // 采集器回来了、小红书也恢复了
  recordCollectorHeartbeat({ intervalMinutes: 10, sites: { xhs: { ok: true } } });
  await evaluateAlerts(new Date(Date.now() + 60_000));
  assert.deepEqual(titles().slice(2).sort(), ["**舆情系统已恢复：本机采集器：小红书已恢复**", "**舆情系统已恢复：本机采集器已重新连接**"].sort());
});

test("消息格式：飞书卡片颜色、自定义 Webhook 的事件与签名", async () => {
  createChannel(validateChannelInput({ name: "飞书", type: "feishu", url: "https://open.feishu.cn/open-apis/bot/v2/hook/x", alerts: true }));
  createChannel(validateChannelInput({ name: "平台", type: "webhook", url: "https://platform.example.com/hook", secret: "s3", alerts: true, periods: [] }));
  for (let i = 0; i < 3; i += 1) recordSourceResult("bili", "failed", "HTTP 412", 0);
  await evaluateAlerts();
  const [fs, wh] = sent as [Sent, Sent];
  assert.equal((fs.body.card as { header: { template: string } }).header.template, "orange", "提醒用橙色");
  assert.equal(wh.headers["x-yuqing-event"], "alert.opened");
  assert.equal(wh.headers["x-yuqing-signature"], `sha256=${createHmac("sha256", "s3").update(wh.raw).digest("hex")}`);
  const a = (wh.body as { alert: AlertView }).alert;
  assert.deepEqual([a.kind, a.target, a.level, a.status], ["source_failing", "bili", "warning", "open"]);
  recordSourceResult("bili", "ok", null, 5);
  await evaluateAlerts();
  assert.equal((sent[2]!.body.card as { header: { template: string } }).header.template, "green");
  assert.equal(sent[3]!.headers["x-yuqing-event"], "alert.resolved");
  const view = toAlertView({ id: 1, kind: "collector_offline", target: "", level: "critical", status: "open", title: "本机采集器已离线", detail: "d", opened_at: new Date().toISOString(), last_notified_at: null, notify_count: 0, resolved_at: null, push_log: "[]" });
  assert.equal(alertMessage(view, "opened").tone, "red");
});

test("渠道可以只收预警；什么都不收要报错", () => {
  const only = createChannel(validateChannelInput({ name: "运维", type: "wecom", url: "https://qyapi.weixin.qq.com/x", periods: [], includeOverview: false, alerts: true }));
  assert.deepEqual([only.alerts, only.periods], [true, []]);
  assert.throws(() => validateChannelInput({ name: "空", type: "wecom", url: "https://a.example.com", periods: [], alerts: false }), /接收什么/);
});

test("接口：采集器心跳（要推送权限）、预警列表、改规则立即检查、测试预警；总览带上未恢复的预警", async () => {
  const app = createApp({ serveWeb: false });
  const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const res = await app.request(path, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, json: (await res.json()) as Record<string, unknown> };
  };
  const reader = (await call("POST", "/api/apikeys", { name: "读", scopes: ["read"] })).json.key as string;
  const pusher = (await call("POST", "/api/apikeys", { name: "采集器", scopes: ["ingest"] })).json.key as string;
  assert.equal((await call("POST", "/open/v1/collector/heartbeat", {}, { authorization: `Bearer ${reader}` })).status, 403);
  const hb = await call("POST", "/open/v1/collector/heartbeat", { intervalMinutes: 10, sites: { douyin: { ok: false, error: "登录已失效" } } }, { authorization: `Bearer ${pusher}` });
  assert.equal(hb.status, 200);
  assert.equal(listCollectors()[0]!.siteStatus.douyin?.error, "登录已失效");

  assert.equal((await call("POST", "/api/alerts/test")).status, 400, "没有接收预警的渠道");
  wecom(true);
  const test1 = await call("POST", "/api/alerts/test");
  assert.equal((test1.json.results as { ok: boolean }[])[0]!.ok, true);
  assert.match(titles()[0]!, /舆情系统预警测试/);

  // 改规则后立即检查：采集器的抖音登录失效马上推送
  const rules = await call("PUT", "/api/settings/alerts", { repeatHours: 6 });
  assert.equal(rules.json.repeatHours, 6);
  assert.match(titles()[1]!, /本机采集器：抖音登录已失效/);
  const list = await call("GET", "/api/alerts");
  assert.deepEqual(((list.json.open as AlertView[]) ?? []).map((a) => a.kind), ["collector_site"]);
  assert.deepEqual((list.json.channels as { name: string }[]).map((c) => c.name), ["运维群"]);
  assert.equal(overview().health.alerts.length, 1);
});
