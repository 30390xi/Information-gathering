#!/usr/bin/env node
// 本机采集器：在一台常开的电脑上，用真实的 Chrome（或 Edge）登录抖音、小红书、黑猫投诉（微博账号）、携程，
// 按舆情系统下发的任务低频采集，把结果推送回舆情系统。登录状态只保存在这台电脑上，不会上传。
//   抖音、小红书、黑猫投诉：用项目的搜索词搜索；
//   携程点评：打开项目设置里填的携程景点页，按最新读取游客点评。
// 每个平台用自己的浏览器窗口和登录资料，几个平台同时采集；同一个平台始终只开一个页面，每次之间随机等待，和以前一样低频。
//
// 推荐用桌面版「舆情采集器」：在舆情系统「本机采集器」页下载 Windows / Mac 安装包，解压后双击运行，
// 不用装 Node.js，地址、密钥、平台、登录都在窗口里操作（scripts/collector-app/）。下面是命令行用法：
//   （先在项目目录运行一次 npm i playwright-core）
//   node scripts/local-collector.mjs login douyin   打开浏览器，扫码登录抖音（只需一次）
//   node scripts/local-collector.mjs login xhs      同上，小红书
//   node scripts/local-collector.mjs login heimao   同上，黑猫投诉（用微博账号扫码登录，不登录搜不了）
//   node scripts/local-collector.mjs login ctrip    打开携程：可以登录携程账号（不登录也能看点评，登录后验证少些），
//                                                  出现滑块验证时也用它打开浏览器手动完成
//   node scripts/local-collector.mjs run            立即跑一轮（含待执行的抖音官方账号历史补采）
//   node scripts/local-collector.mjs backfill [--only 央视新闻]  只执行后台「补采历史」里的抖音官方账号任务（可指定单个账号）
//   node scripts/local-collector.mjs serve          常驻运行，每 INTERVAL_HOURS 小时一轮；每 10 分钟发一次心跳，
//                                                  离线或平台登录失效时舆情系统会推送预警
//
// 环境变量：
//   SERVER_URL      舆情系统地址，例如 http://192.168.1.10:8788（必填）
//   API_KEY         开放接口里创建的密钥，需要「推送」权限（必填）
//   PROFILE_DIR     采集器的数据目录（各平台的浏览器登录资料、本机编号），默认 ~/.yuqing-collector
//   COLLECTOR_NAME  在舆情系统里显示的名称，默认电脑名
//   SITES           这台电脑负责哪些平台，逗号分隔（douyin,xhs,heimao,ctrip），默认全部；几台电脑分工时用
//   PARALLEL        同时采集几个平台，默认 4（全部同时）；1 = 一个平台采完再采下一个
//   CHROME_CHANNEL  auto（默认：有 Chrome 用 Chrome，没有用 Edge）、chrome、msedge；bundled = Playwright 自带的浏览器
//   CHROME_PATH     浏览器程序的完整路径（装在非默认位置时）
//   HEADLESS        1 = 不显示浏览器窗口（更容易触发验证，默认 0）
//   INTERVAL_HOURS  serve 模式的间隔，默认 5
//   PER_QUERY       每个搜索词最多取多少条，默认 20
//   DETAIL_PER_QUERY 开启「带回热门评论」时，每个搜索词最多打开几条新内容的详情页，默认 5
//   REVIEW_PAGES    携程景点页每轮最多读几页点评（每页约 10 条，读到已经入库的就停），默认 3
//   DEBUG_DIR       设置后把读到的黑猫投诉、携程数据存进这个目录（页面改版、读不到数据时发给开发人员排查）
//
// 排序、时间范围、要不要带回热门评论、携程是否只要中差评，在舆情系统「信息源」里对应的源设置，随任务下发，不用改这个脚本。
// 采集方式：打开平台自己的页面，读取页面自己加载的数据（签名由页面脚本自己计算，不做任何破解），
// 读不到时退回读取页面上的卡片。每次之间随机等待 10–25 秒，遇到登录失效或验证码就停止该平台本轮的采集。
// 请遵守各平台的用户协议并保持低频；采集量大或要求稳定时，请改用正规的数据服务接口。

import { createHash, randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

try {
  process.loadEnvFile(fileURLToPath(new URL("../.env.collector", import.meta.url)));
} catch {
  /* 没有 .env.collector 时忽略 */
}

/** 采集器版本：和舆情系统同一个版本号（桌面版打包时写进 package.json） */
export const VERSION = (() => {
  try {
    return String(JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version || "0");
  } catch {
    return "0";
  }
})();

const HEARTBEAT_MINUTES = 10;
const OS_NAME = process.platform === "win32" ? "windows" : process.platform === "darwin" ? "mac" : "linux";
const BROWSER_CHOICES = ["auto", "chrome", "msedge", "bundled"];

const clamp = (v, min, max, fallback) => {
  const n = Number(v);
  return Number.isFinite(n) && v !== "" && v !== null ? Math.min(Math.max(n, min), max) : fallback;
};
const clampInt = (v, min, max, fallback) => Math.round(clamp(v, min, max, fallback));

/**
 * 舆情系统地址：补上 http://，去掉末尾的斜杠和从浏览器地址栏复制来的 #/页面、?参数、index.html；认不出返回空串。
 * 后台放在反向代理的子路径下时（https://x.com/yuqing）保留路径。
 */
export function normalizeServerUrl(v) {
  let s = String(v ?? "").trim();
  if (!s) return "";
  if (!/^https?:\/\//i.test(s)) s = `http://${s}`;
  try {
    const u = new URL(s);
    if (!u.hostname) return "";
    const path = u.pathname.replace(/\/index\.html?$/i, "").replace(/\/+$/, "");
    return `${u.protocol}//${u.host}${path}`;
  } catch {
    return "";
  }
}

/** 「douyin,xhs」→ 认识的平台列表；没写或一个都不认识返回 null（= 全部平台） */
function sitesFromEnv(v) {
  const list = String(v ?? "")
    .split(/[\s,，、]+/)
    .filter((s) => s in SITE_INFO);
  return list.length ? list : null;
}

/** 平台的名称（日志、提示里用中文名） */
const SITE_INFO = { douyin: "抖音", xhs: "小红书", heimao: "黑猫投诉", ctrip: "携程" };
const siteName = (site) => SITE_INFO[site] ?? site;

/**
 * 运行配置。命令行版从环境变量读；桌面版用 configure() 传入，改了立即生效（下一次用到时）。
 */
const cfg = {
  server: normalizeServerUrl(process.env.SERVER_URL),
  apiKey: (process.env.API_KEY || "").trim(),
  home: process.env.PROFILE_DIR || join(homedir(), ".yuqing-collector"),
  name: (process.env.COLLECTOR_NAME || "").trim().slice(0, 40) || hostname().slice(0, 40),
  collectorId: (process.env.COLLECTOR_ID || "").trim(),
  kind: "cli",
  /** 这台电脑负责的平台；null = 全部 */
  sites: sitesFromEnv(process.env.SITES),
  parallel: clampInt(process.env.PARALLEL || 4, 1, 4, 4),
  browser: BROWSER_CHOICES.includes(process.env.CHROME_CHANNEL) ? process.env.CHROME_CHANNEL : "auto",
  executablePath: (process.env.CHROME_PATH || "").trim(),
  headless: process.env.HEADLESS === "1",
  intervalHours: clamp(process.env.INTERVAL_HOURS || 5, 1, 72, 5),
  perQuery: clampInt(process.env.PER_QUERY || 20, 5, 50, 20),
  detailPerQuery: clampInt(process.env.DETAIL_PER_QUERY || 5, 0, 20, 5),
  reviewPages: clampInt(process.env.REVIEW_PAGES || 3, 1, 10, 3),
  debugDir: process.env.DEBUG_DIR || "",
};

/** 改运行配置（桌面版用）：不认识的、空的值忽略，数值按范围收拢 */
export function configure(patch = {}) {
  const p = patch || {};
  if (p.server !== undefined) cfg.server = normalizeServerUrl(p.server);
  if (p.apiKey !== undefined) cfg.apiKey = String(p.apiKey ?? "").trim();
  if (p.home) cfg.home = String(p.home);
  if (p.name !== undefined) cfg.name = String(p.name ?? "").trim().slice(0, 40) || hostname().slice(0, 40);
  if (p.kind) cfg.kind = p.kind === "app" ? "app" : "cli";
  if (p.sites !== undefined) {
    const list = Array.isArray(p.sites) ? [...new Set(p.sites.filter((s) => s in SITE_INFO))] : null;
    cfg.sites = list && list.length < Object.keys(SITE_INFO).length ? list : null;
  }
  if (p.parallel !== undefined) cfg.parallel = clampInt(p.parallel, 1, 4, cfg.parallel);
  if (p.browser !== undefined) cfg.browser = BROWSER_CHOICES.includes(p.browser) ? p.browser : "auto";
  if (p.executablePath !== undefined) cfg.executablePath = String(p.executablePath ?? "").trim();
  if (p.headless !== undefined) cfg.headless = Boolean(p.headless);
  if (p.intervalHours !== undefined) cfg.intervalHours = clamp(p.intervalHours, 1, 72, cfg.intervalHours);
  if (p.perQuery !== undefined) cfg.perQuery = clampInt(p.perQuery, 5, 50, cfg.perQuery);
  if (p.detailPerQuery !== undefined) cfg.detailPerQuery = clampInt(p.detailPerQuery, 0, 20, cfg.detailPerQuery);
  if (p.reviewPages !== undefined) cfg.reviewPages = clampInt(p.reviewPages, 1, 10, cfg.reviewPages);
  if (p.debugDir !== undefined) cfg.debugDir = String(p.debugDir ?? "");
  return getConfig();
}

export function getConfig() {
  return { ...cfg, sites: enabledSites(), collectorId: collectorId() };
}

/** 这台电脑负责的平台（固定顺序） */
export function enabledSites() {
  return Object.keys(SITE_INFO).filter((s) => !cfg.sites || cfg.sites.includes(s));
}

export function isConfigured() {
  return Boolean(cfg.server && cfg.apiKey);
}

/** 本机编号：第一次用到时生成，存在数据目录里，舆情系统靠它区分是哪台电脑（重装系统、换目录才会变） */
function collectorId() {
  if (cfg.collectorId) return cfg.collectorId;
  const file = join(cfg.home, "collector-id");
  try {
    const v = readFileSync(file, "utf8").trim();
    if (/^[\w-]{8,64}$/.test(v)) return (cfg.collectorId = v);
  } catch {
    /* 第一次运行 */
  }
  const id = `c-${randomUUID().replace(/-/g, "").slice(0, 20)}`;
  try {
    mkdirSync(cfg.home, { recursive: true });
    writeFileSync(file, id);
  } catch {
    /* 写不了也能用，只是下次换一个编号 */
  }
  return (cfg.collectorId = id);
}

/** 可以提前结束的等待：停止本轮时立刻返回 */
const sleep = (ms, signal) =>
  new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });
/** 测试时把等待缩短（__test.setDelayScale） */
let delayScale = 1;
const jitter = (min, max, signal) => sleep((min + Math.random() * (max - min)) * delayScale, signal);

/** 日志：命令行版打印出来；桌面版另外登记了接收者（写日志文件、显示在窗口里） */
const logSinks = new Set();
export function onLog(fn) {
  logSinks.add(fn);
  return () => logSinks.delete(fn);
}
function log(...args) {
  const at = new Date();
  const line = args.map((a) => (typeof a === "string" ? a : a instanceof Error ? a.message : String(a))).join(" ");
  if (!logSinks.size) console.log(at.toLocaleString("zh-CN", { hour12: false }), line);
  for (const fn of logSinks) {
    try {
      fn({ at: at.toISOString(), line });
    } catch {
      /* 接收者出错不影响采集 */
    }
  }
}
const pad2 = (n) => String(n).padStart(2, "0");

/** 「1.2万」「3456」「10w+」→ 数字 */
export function parseCount(v) {
  if (typeof v === "number") return v;
  const s = String(v ?? "").trim().toLowerCase().replace(/\+$/, "");
  if (!s) return undefined;
  const m = /^([\d.]+)\s*(万|w|亿)?$/.exec(s);
  if (!m) return undefined;
  const n = Number(m[1]) * (m[2] === "亿" ? 1e8 : m[2] ? 1e4 : 1);
  return Number.isFinite(n) ? Math.round(n) : undefined;
}

function firstSentence(text, max = 100) {
  const t = String(text || "").replace(/\s+/g, " ").trim();
  const cut = t.split(/[。！!？?\n]/)[0] || t;
  return (cut.length >= 6 ? cut : t).slice(0, max);
}

/**
 * 各种时间写法 → ISO 时间：秒或毫秒时间戳、「/Date(1733369400000+0800)/」、「2026-12-05 10:30」「2026年12月5日」、
 * 「3 小时前」「昨天 10:30」「12-05」。没写时区的按北京时间；认不出返回 null。
 */
function parseTime(v, now = Date.now()) {
  if (v === null || v === undefined || v === "") return null;
  if (typeof v === "number") return Number.isFinite(v) && v > 0 ? new Date(v < 1e12 ? v * 1000 : v).toISOString() : null;
  const s = String(v).trim();
  let m = /\/Date\((\d+)(?:[+-]\d{4})?\)\//.exec(s);
  if (m) return new Date(Number(m[1])).toISOString();
  if (/^(\d{10}|\d{13})$/.test(s)) return parseTime(Number(s), now);
  const at = (y, mo, d, h = 0, mi = 0) => {
    const t = Date.parse(`${y}-${pad2(mo)}-${pad2(d)}T${pad2(h)}:${pad2(mi)}:00+08:00`);
    return Number.isNaN(t) ? null : t;
  };
  const iso = (t) => (t === null ? null : new Date(t).toISOString());
  m = /(\d{4})\s*[-/.年]\s*(\d{1,2})\s*[-/.月]\s*(\d{1,2})\s*日?(?:\s*(\d{1,2}):(\d{2}))?/.exec(s);
  if (m) return iso(at(m[1], m[2], m[3], m[4] ?? 0, m[5] ?? 0));
  if (/^刚刚/.test(s)) return new Date(now).toISOString();
  m = /(\d+)\s*(秒|分钟|小时|天)前/.exec(s);
  if (m) return new Date(now - Number(m[1]) * { 秒: 1000, 分钟: 60_000, 小时: 3_600_000, 天: 86_400_000 }[m[2]]).toISOString();
  // 北京时间的今天
  const bj = new Date(now + 8 * 3_600_000);
  const [ty, tm, td] = [bj.getUTCFullYear(), bj.getUTCMonth() + 1, bj.getUTCDate()];
  m = /(今天|昨天|前天)\s*(?:(\d{1,2}):(\d{2}))?/.exec(s);
  if (m) {
    const t = at(ty, tm, td, m[2] ?? 0, m[3] ?? 0);
    return iso(t === null ? null : t - { 今天: 0, 昨天: 1, 前天: 2 }[m[1]] * 86_400_000);
  }
  // 「12-05」「12月5日 10:30」：今年的；算出来在将来就是去年的
  m = /^(\d{1,2})\s*[-/月]\s*(\d{1,2})\s*日?(?:\s*(\d{1,2}):(\d{2}))?$/.exec(s);
  if (m) {
    let t = at(ty, m[1], m[2], m[3] ?? 0, m[4] ?? 0);
    if (t !== null && t > now + 86_400_000) t = at(ty - 1, m[1], m[2], m[3] ?? 0, m[4] ?? 0);
    return iso(t);
  }
  return null;
}

/** 去掉 HTML 标签（黑猫投诉的标题里有给关键词上色的 <span>）、实体和多余空白 */
function stripTags(v) {
  if (v === null || v === undefined) return "";
  return String(v)
    .replace(/<[^>]*>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
}

/** JSON 或 JSONP（jQuery123({...})）→ 对象；解析不了返回 null */
function parseLooseJson(text) {
  const t = String(text ?? "").trim();
  if (!t) return null;
  try {
    return JSON.parse(t);
  } catch {
    /* 可能是 JSONP */
  }
  const m = /^[\w$.]+\s*\(([\s\S]*)\)\s*;?$/.exec(t);
  if (!m) return null;
  try {
    return JSON.parse(m[1]);
  } catch {
    return null;
  }
}

/** 在 JSON 里找第一层满足条件的对象数组（不依赖具体路径：接口改版换了层级也找得到） */
function findList(json, accept, depth = 0, out = []) {
  if (!json || typeof json !== "object" || depth > 8) return out;
  if (Array.isArray(json)) {
    const hits = json.filter(accept);
    if (hits.length) {
      out.push(...hits);
      return out;
    }
  }
  for (const v of Object.values(json)) findList(v, accept, depth + 1, out);
  return out;
}

/** 等到条件成立，最多等 timeoutMs */
async function waitUntil(fn, timeoutMs, stepMs = 300) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (fn()) return true;
    await sleep(stepMs);
  }
  return fn();
}

function blockedError(reason) {
  return Object.assign(new Error(reason), { blocked: true });
}

/** 依次试几个选择器，点第一个看得见的；都没有返回 false */
async function clickFirst(page, selectors) {
  for (const sel of selectors) {
    const loc = page.locator(sel).first();
    try {
      if (!(await loc.isVisible())) continue;
      await loc.scrollIntoViewIfNeeded({ timeout: 3000 }).catch(() => undefined);
      await loc.click({ timeout: 3000 });
      return true;
    } catch {
      /* 试下一个 */
    }
  }
  return false;
}

let dumpCount = 0;
/** DEBUG_DIR 设置时，把读到的平台数据存下来，页面改版、读不到数据时发给开发人员排查 */
function dumpDebug(site, url, data) {
  if (!cfg.debugDir || data === null || dumpCount >= 200) return;
  try {
    mkdirSync(cfg.debugDir, { recursive: true });
    dumpCount += 1;
    writeFileSync(join(cfg.debugDir, `${site}-${Date.now()}-${dumpCount}.json`), JSON.stringify({ url, data }, null, 1).slice(0, 500_000));
  } catch {
    /* 存不了就算了 */
  }
}

/* ------------------------------------------------------------------ *
 * 与舆情系统通信
 * ------------------------------------------------------------------ */

async function call(path, init = {}) {
  const res = await fetch(cfg.server + path, {
    ...init,
    headers: { authorization: `Bearer ${cfg.apiKey}`, "content-type": "application/json", "x-collector-id": collectorId(), ...(init.headers || {}) },
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    /* 非 JSON */
  }
  if (!res.ok) throw new Error(`${path.split("?")[0]} 返回 ${res.status}：${data?.error?.message || text.slice(0, 120)}`);
  return data;
}

/** 各平台最近一次采集的状态，随心跳上报：登录失效、出现验证码时舆情系统会推送预警 */
const siteStatus = {};
let heartbeatSupported = true;

/** 心跳里带上的本机信息：舆情系统据此区分几台采集器、显示各自负责的平台 */
function identity() {
  return { collectorId: collectorId(), name: cfg.name, version: VERSION, os: OS_NAME, kind: cfg.kind, enabledSites: enabledSites() };
}

/** 心跳：告诉舆情系统采集器还在运行（采集中也照常发） */
export async function heartbeat() {
  if (!heartbeatSupported || !isConfigured()) return false;
  try {
    await call("/open/v1/collector/heartbeat", {
      method: "POST",
      body: JSON.stringify({
        ...identity(),
        intervalMinutes: HEARTBEAT_MINUTES,
        intervalHours: cfg.intervalHours,
        sites: siteStatus,
        running: state.running,
        paused: schedule.paused,
        nextRunAt: schedule.nextRunAt,
      }),
    });
    return true;
  } catch (err) {
    if (/ 404：/.test(err.message)) {
      heartbeatSupported = false;
      log("舆情系统版本较旧，不支持心跳，已停用心跳（不影响采集）");
    } else {
      log(`心跳发送失败：${err.message}`);
    }
    return false;
  }
}

/** 取本机要做的采集任务：告诉舆情系统这台电脑负责哪些平台（旧版系统不认识这些参数，照样返回全部，这里再筛一遍） */
async function fetchTasks() {
  const mine = enabledSites();
  const q = new URLSearchParams({ collector: collectorId(), name: cfg.name, sites: mine.join(",") });
  const { data } = await call(`/open/v1/collector/tasks?${q}`);
  return (Array.isArray(data) ? data : []).filter((t) => mine.includes(t?.site));
}

/**
 * 测试能不能连上舆情系统（桌面版「测试连接」）：地址对不对、密钥能不能用、有没有推送权限。
 * 返回 { ok, message, info }，message 是给人看的一句话（连不上时说明可能的原因）。
 */
export async function testConnection(input = {}) {
  const server = normalizeServerUrl(input.server ?? cfg.server);
  const apiKey = String(input.apiKey ?? cfg.apiKey ?? "").trim();
  if (!server) return { ok: false, message: "请填写舆情系统的地址，例如 http://192.168.1.10:8788" };
  if (!apiKey) return { ok: false, message: "请填写接入密钥（在舆情系统「本机采集器」或「开放接口」页获取）" };
  const get = async (path) => {
    const res = await fetch(server + path, { headers: { authorization: `Bearer ${apiKey}`, "x-collector-id": collectorId() }, signal: AbortSignal.timeout(12_000) });
    const text = await res.text();
    let data = null;
    try {
      data = JSON.parse(text);
    } catch {
      /* 非 JSON：多半不是舆情系统 */
    }
    return { status: res.status, data };
  };
  try {
    let r = await get(`/open/v1/collector/hello?${new URLSearchParams({ collector: collectorId(), name: cfg.name, sites: enabledSites().join(",") })}`);
    let legacy = false;
    if (r.status === 404 && r.data?.error) {
      // 旧版舆情系统没有这个接口：用取任务的接口试
      legacy = true;
      r = await get("/open/v1/collector/tasks");
    }
    if (r.status === 401) return { ok: false, message: "接入密钥不对，或者已经在舆情系统里停用了：请重新复制密钥" };
    if (r.status === 403) return { ok: false, message: "这个密钥没有「推送」权限：请在舆情系统「开放接口」里新建一个勾选了「推送」的密钥" };
    if (r.status === 429) return { ok: false, message: "请求太频繁，过一分钟再试" };
    if (!r.data || typeof r.data !== "object") return { ok: false, message: `这个地址不是舆情系统（返回 HTTP ${r.status}，不是接口数据）：请检查地址和端口` };
    if (r.status >= 400) return { ok: false, message: `舆情系统返回 ${r.status}：${r.data?.error?.message || "未知错误"}` };
    if (legacy) {
      const n = Array.isArray(r.data.data) ? r.data.data.length : 0;
      return { ok: true, message: `已连接（舆情系统版本较旧，建议升级）：目前有 ${n} 个采集任务`, info: { legacy: true, tasks: n } };
    }
    const d = r.data.data ?? {};
    const mine = enabledSites().reduce((sum, s) => sum + (d.sites?.[s] ?? 0), 0);
    const tip = Number(d.projects) ? `，本机负责的平台有 ${mine} 个采集任务` : "，还没有启用的项目";
    return { ok: true, message: `已连接「${d.name || "舆情系统"}」（版本 ${d.version || "?"}，密钥「${d.keyName || "?"}」）${tip}`, info: d };
  } catch (err) {
    return { ok: false, message: networkErrorText(err, server) };
  }
}

/** 网络错误 → 给人看的原因 */
function networkErrorText(err, server) {
  const code = err?.cause?.code || err?.code || "";
  const host = (() => {
    try {
      return new URL(server).host;
    } catch {
      return server;
    }
  })();
  if (err?.name === "TimeoutError" || /TIMEOUT|ETIMEDOUT/.test(code)) return `连接 ${host} 超时：请确认两台电脑在同一个网络里、地址和端口没写错，并且舆情系统那台电脑的防火墙放行了这个端口`;
  if (code === "ECONNREFUSED") return `${host} 拒绝连接：舆情系统没在运行，或者只允许本机访问（.env 里 HOST=127.0.0.1）。让别的电脑连接，要把 HOST 改成 0.0.0.0 后重启舆情系统`;
  if (code === "ENOTFOUND" || code === "EAI_AGAIN") return `找不到 ${host}：地址写错了，或者这台电脑解析不了这个域名`;
  if (code === "EHOSTUNREACH" || code === "ENETUNREACH") {
    // macOS 15 起，没被允许访问「本地网络」的 App 连局域网地址也是这个错误
    const mac = process.platform === "darwin" ? "；Mac 上还要在「系统设置 → 隐私与安全性 → 本地网络」里打开「舆情采集器」" : "";
    return `到不了 ${host}：两台电脑不在同一个网络，或者网络不通${mac}`;
  }
  if (/CERT|SSL|TLS/i.test(code) || /certificate/i.test(String(err?.cause?.message || ""))) return `${host} 的 https 证书有问题：可以改用 http 地址，或者给舆情系统换一个有效证书`;
  return `连不上 ${host}：${err?.cause?.message || err?.message || err}`;
}

async function push(task, query, items) {
  if (!items.length) return { inserted: 0, matched: 0 };
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const r = await call("/open/v1/ingest", { method: "POST", body: JSON.stringify({ source: task.sourceId, projectId: task.projectId, query, items: items.slice(0, 200) }) });
      return r.data;
    } catch (err) {
      log(`回传失败（第 ${attempt} 次）：${err.message}`);
      if (attempt === 3) return { inserted: 0, matched: 0, error: err.message };
      await sleep(3000 * attempt);
    }
  }
}

/** 这些内容里有没有还没入库的（查询失败时当作有） */
async function anyUnseen(items) {
  if (!items.length) return true;
  try {
    const r = await call("/open/v1/collector/unseen", { method: "POST", body: JSON.stringify({ urls: items.map((it) => it.url).slice(0, 200) }) });
    return (r?.data?.unseen ?? []).length > 0;
  } catch {
    return true;
  }
}

/* ------------------------------------------------------------------ *
 * 浏览器：每个平台一个浏览器资料目录（登录状态各存各的），几个平台能同时开窗口采集
 * ------------------------------------------------------------------ */

/** 常见的安装位置（Playwright 找 channel 时也看这些地方）；~ 和 %变量% 运行时展开 */
const BROWSER_PATHS = {
  win32: [
    ["chrome", "Chrome", ["%LOCALAPPDATA%\\Google\\Chrome\\Application\\chrome.exe", "%PROGRAMFILES%\\Google\\Chrome\\Application\\chrome.exe", "%PROGRAMFILES(X86)%\\Google\\Chrome\\Application\\chrome.exe"]],
    ["msedge", "Edge", ["%PROGRAMFILES(X86)%\\Microsoft\\Edge\\Application\\msedge.exe", "%PROGRAMFILES%\\Microsoft\\Edge\\Application\\msedge.exe", "%LOCALAPPDATA%\\Microsoft\\Edge\\Application\\msedge.exe"]],
  ],
  darwin: [
    ["chrome", "Chrome", ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "~/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"]],
    ["msedge", "Edge", ["/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge", "~/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"]],
  ],
  linux: [
    ["chrome", "Chrome", ["/opt/google/chrome/chrome", "/usr/bin/google-chrome", "/usr/bin/google-chrome-stable"]],
    ["msedge", "Edge", ["/opt/microsoft/msedge/msedge", "/usr/bin/microsoft-edge"]],
    ["chromium", "Chromium", ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/snap/bin/chromium"]],
  ],
};

function expandPath(p) {
  let missing = false;
  const out = p.replace(/^~(?=[\\/])/, homedir()).replace(/%([^%]+)%/g, (_, k) => {
    const v = process.env[k];
    if (!v) missing = true;
    return v ?? "";
  });
  return missing ? "" : out;
}

/** 这台电脑上装了的浏览器：[{ id: "chrome" | "msedge" | "chromium", name, path }]，Chrome 在前 */
export function findBrowsers() {
  const out = [];
  for (const [id, name, paths] of BROWSER_PATHS[process.platform] ?? BROWSER_PATHS.linux) {
    for (const p of paths) {
      const abs = expandPath(p);
      if (abs && existsSync(abs)) {
        out.push({ id, name, path: abs });
        break;
      }
    }
  }
  return out;
}

const NO_BROWSER = "没找到 Chrome 或 Edge 浏览器：请先安装 Chrome（https://www.google.cn/chrome/）";

/** 用哪个浏览器：指定了路径用路径；auto 用找到的第一个（Chrome 优先）；chrome / msedge 找不到时交给 Playwright 再找一遍 */
function launchTarget() {
  if (cfg.executablePath) return { executablePath: cfg.executablePath };
  if (cfg.browser === "bundled") return {};
  const found = findBrowsers();
  if (cfg.browser === "auto") {
    if (!found.length) throw new Error(NO_BROWSER);
    return { executablePath: found[0].path };
  }
  const b = found.find((x) => x.id === cfg.browser);
  return b ? { executablePath: b.path } : { channel: cfg.browser };
}

/** 启动浏览器失败的原因 → 给人看的话 */
function launchErrorText(err) {
  const m = String(err?.message || err);
  if (m === NO_BROWSER) return m;
  if (/Executable doesn't exist|is not found at|distribution .*not found|spawn .*ENOENT/i.test(m)) {
    return cfg.browser === "msedge" ? "没找到 Edge 浏览器：请安装 Edge，或者在采集器里改用 Chrome" : NO_BROWSER;
  }
  if (/ProcessSingleton|existing browser session|already (running|in use)|user data dir/i.test(m)) {
    return "这个平台的浏览器资料正被别的窗口占用：请先关掉这个平台的浏览器窗口（比如还开着的登录窗口），并确认这台电脑上没有另一个采集器在运行";
  }
  return m.split("\n")[0].slice(0, 300);
}

let playwrightModule = null;
/** 桌面版自带 playwright-core；命令行版用项目里装的 playwright-core 或 playwright */
async function playwright() {
  if (!playwrightModule) {
    playwrightModule = import("playwright-core")
      .catch(() => import("playwright"))
      .catch(() => {
        playwrightModule = null;
        throw new Error("缺少 playwright-core：请在项目目录运行 npm i playwright-core（桌面版已经自带，不用装）");
      });
  }
  return playwrightModule;
}

/** 旧版所有平台共用数据目录本身这一个浏览器资料；采集器自己的文件放在旁边，复制时跳过 */
const OWN_ENTRIES = new Set(["browser", "panel-browser", "logs", "collector-id", "collector.json", "panel.json"]);
/** 缓存之类不影响登录状态的目录，不复制 */
const PROFILE_SKIP = new Set([
  "Cache", "Code Cache", "GPUCache", "ShaderCache", "GrShaderCache", "GraphiteDawnCache", "DawnCache", "DawnGraphiteCache", "DawnWebGPUCache",
  "component_crx_cache", "Crashpad", "CacheStorage", "ScriptCache", "optimization_guide_model_store", "Safe Browsing", "segmentation_platform",
  "OnDeviceHeadSuggestModel", "BrowserMetrics", "lockfile",
]);

function copyProfile(src, dst, top) {
  mkdirSync(dst, { recursive: true });
  for (const e of readdirSync(src, { withFileTypes: true })) {
    if ((top && OWN_ENTRIES.has(e.name)) || PROFILE_SKIP.has(e.name) || e.name.startsWith("Singleton")) continue;
    if (e.isDirectory()) copyProfile(join(src, e.name), join(dst, e.name), false);
    else if (e.isFile()) copyFileSync(join(src, e.name), join(dst, e.name));
  }
}

/**
 * 这个平台的浏览器资料目录。旧版采集器（所有平台共用一个）登录过的，第一次用新版时复制一份过来，不用重新扫码；
 * 复制不了（旧版还在运行、文件被占用）就从头开始，需要重新登录。
 */
function siteProfileDir(site) {
  const dir = join(cfg.home, "browser", site);
  if (existsSync(dir) || !existsSync(join(cfg.home, "Local State"))) return dir;
  try {
    copyProfile(cfg.home, dir, true);
    log(`[${siteName(site)}] 沿用了旧版采集器的登录状态`);
  } catch (err) {
    rmSync(dir, { recursive: true, force: true });
    log(`[${siteName(site)}] 没能沿用旧版采集器的登录状态（${err.code || err.message}），需要重新登录一次`);
  }
  return dir;
}

async function openContext(site, headless) {
  let ctx;
  try {
    const { chromium } = await playwright();
    ctx = await chromium.launchPersistentContext(siteProfileDir(site), {
      ...launchTarget(),
      headless,
      viewport: { width: 1360, height: 900 },
      locale: "zh-CN",
      timezoneId: "Asia/Shanghai",
      args: ["--no-first-run", "--no-default-browser-check", "--disable-blink-features=AutomationControlled"],
    });
  } catch (err) {
    throw new Error(launchErrorText(err));
  }
  return ctx;
}

/** 页面上出现了登录框或验证码 */
async function blockedReason(page, site) {
  const url = page.url();
  if (site === "ctrip" && /^https?:\/\/[^/]*verify\.ctrip\.com/i.test(url)) return "出现验证码";
  if (site === "heimao" && /^https?:\/\/(passport\.weibo\.(com|cn)|login\.sina\.com\.cn|passport\.sina\.(com\.)?cn)/i.test(url)) return "登录已失效";
  const text = await page.evaluate(() => (document.body?.innerText || "").slice(0, 5000)).catch(() => "");
  // 点评、投诉里常有「验证码」这类字眼（「取票要验证码」「收不到验证码」）：这两个平台只在页面很短（验证页、登录页）时按文字判断
  if ((site === "ctrip" || site === "heimao") && text.length > 1500) return null;
  if (/验证码|拖动滑块|请完成下列验证|安全验证|captcha/i.test(text)) return "出现验证码";
  if (site === "xhs" && /登录后查看搜索结果/.test(text)) return "登录已失效";
  if (site === "douyin" && /登录后即可|扫码登录|请先登录/.test(text) && !/搜索结果/.test(text)) return "登录已失效";
  if (site === "heimao" && /扫码登录|账号登录|请先登录/.test(text)) return "登录已失效";
  return null;
}

/** 检测抖音 / 快手等页面是否弹出验证码弹窗（包括 iframe 里的滑块验证码与跳转验证页） */
async function isCaptchaVisible(page, site) {
  if (site === "kuaishou" && /captcha|verify|security/i.test(page.url())) return true;
  if (site === "douyin" || site === "kuaishou") {
    const cap = await page
      .locator('#captcha_container, [id*="captcha"], .captcha_verify_container, [class*="captcha-modal"], iframe[src*="captcha"], iframe[src*="verify"]')
      .first()
      .isVisible()
      .catch(() => false);
    if (cap) return true;
  }
  return (await blockedReason(page, site)) === "出现验证码";
}

/** 遇到验证码时不关浏览器，等待人工在打开的窗口里手动完成验证，通过后返回 true 自动继续 */
async function waitForManualCaptcha(page, site, maxWaitSec = 300) {
  if (cfg.headless) return false;
  await page.bringToFront().catch(() => undefined);
  log(`[${site}] ⚠️ 检测到验证码，浏览器保持打开！请在 Chrome 窗口里手动完成验证（最多等待 ${maxWaitSec} 秒，通过后会自动继续）…`);
  const deadline = Date.now() + maxWaitSec * 1000;
  let elapsed = 0;
  while (Date.now() < deadline) {
    await page.waitForTimeout(2_000);
    elapsed += 2;
    const still = await isCaptchaVisible(page, site);
    if (!still) {
      await page.waitForTimeout(1_500);
      log(`[${site}] ✅ 验证码已通过（等待 ${elapsed} 秒），继续采集！`);
      return true;
    }
    if (elapsed % 30 === 0) {
      log(`[${site}] 仍在等待人工完成验证码…（已等待 ${elapsed}/${maxWaitSec} 秒）`);
    }
  }
  log(`[${site}] 等待人工验证超时（${maxWaitSec} 秒）`);
  return false;
}

/* ------------------------------------------------------------------ *
 * 采集方式（舆情系统随任务下发；旧版系统没有，按默认）
 * ------------------------------------------------------------------ */

const DEFAULT_OPTIONS = { sort: "latest", within: 7, comments: 0 };

function taskOptions(task) {
  const o = task?.options || {};
  const within = [0, 1, 7, 180].includes(Number(o.within)) ? Number(o.within) : DEFAULT_OPTIONS.within;
  return {
    sort: o.sort === "general" ? "general" : "latest",
    within,
    comments: Math.min(Math.max(Math.round(Number(o.comments)) || 0, 0), 20),
    // 携程：只要中差评
    ...(o.lowOnly === true ? { lowOnly: true } : {}),
  };
}

/** 平台的时间筛选不一定生效（排序选了综合时也会混进老内容），按发布时间再筛一遍；没有发布时间的保留 */
function withinWindow(items, within, now = Date.now()) {
  if (!within) return items;
  const since = now - within * 86_400_000;
  return items.filter((it) => !it.publishedAt || Date.parse(it.publishedAt) >= since);
}

/** 只要中差评：去掉 4 分及以上的；没有打分的保留（交给 AI 判断） */
function lowOnlyFilter(items, lowOnly) {
  return lowOnly ? items.filter((it) => !(it.metrics?.rating > 3)) : items;
}

/* ------------------------------------------------------------------ *
 * 抖音
 * ------------------------------------------------------------------ */

/** 搜索页地址：type=video 只看视频；sort_type 2 = 最新发布、0 = 综合；publish_time 1 / 7 / 180 天、0 = 不限 */
function douyinSearchUrl(query, opts = DEFAULT_OPTIONS) {
  return `https://www.douyin.com/search/${encodeURIComponent(query)}?type=video&sort_type=${opts.sort === "latest" ? 2 : 0}&publish_time=${opts.within}`;
}

function mapAweme(a) {
  if (!a || !a.aweme_id) return null;
  const desc = String(a.desc || "").trim();
  const st = a.statistics || {};
  const cover = a.video?.cover?.url_list?.[0] || a.video?.origin_cover?.url_list?.[0] || null;
  return {
    url: `https://www.douyin.com/video/${a.aweme_id}`,
    title: firstSentence(desc) || `抖音视频 ${a.aweme_id}`,
    summary: desc.slice(0, 1000) || null,
    author: a.author?.nickname || null,
    siteName: "抖音",
    publishedAt: a.create_time ? new Date(a.create_time * 1000).toISOString() : null,
    imageUrl: cover,
    platform: "douyin",
    metrics: { likes: st.digg_count, comments: st.comment_count, shares: st.share_count, collects: st.collect_count, views: st.play_count || undefined },
    raw: { awemeId: a.aweme_id, ip: a.ip_attribution || null },
  };
}

function awemesFromJson(json) {
  const out = [];
  const list = Array.isArray(json?.data) ? json.data : Array.isArray(json?.aweme_list) ? json.aweme_list.map((x) => ({ aweme_info: x })) : [];
  for (const entry of list) {
    const a = entry?.aweme_info || entry?.aweme_mix_info?.mix_items?.[0] || (entry?.aweme_id ? entry : null);
    const item = mapAweme(a);
    if (item) out.push(item);
  }
  return out;
}

async function searchDouyin(page, query, opts = DEFAULT_OPTIONS) {
  const found = new Map();
  const onResponse = async (res) => {
    const u = res.url();
    if (!/\/aweme\/v1\/web\/(search\/item|general\/search)/.test(u)) return;
    try {
      for (const it of awemesFromJson(await res.json())) if (!found.has(it.url)) found.set(it.url, it);
    } catch {
      /* 流式或已释放的响应 */
    }
  };
  page.on("response", onResponse);
  try {
    await page.goto(douyinSearchUrl(query, opts), { waitUntil: "domcontentloaded", timeout: 45_000 });
    await jitter(4000, 6000);
    const blocked = await blockedReason(page, "douyin");
    if (blocked) throw blockedError(blocked);
    for (let i = 0; i < 4 && found.size < cfg.perQuery; i += 1) {
      await page.mouse.wheel(0, 1600 + Math.random() * 600);
      await jitter(1500, 2800);
    }
    if (!found.size) {
      // 退回读取页面卡片
      const cards = await page.evaluate(() =>
        Array.from(document.querySelectorAll('a[href*="/video/"]')).map((a) => ({ url: a.href.split("?")[0], text: (a.innerText || "").trim() })),
      );
      for (const c of cards) {
        if (!/\/video\/\d+/.test(c.url) || found.has(c.url) || !c.text) continue;
        found.set(c.url, { url: c.url, title: firstSentence(c.text.split("\n").find((l) => l.length > 6) || c.text), summary: c.text.slice(0, 500), siteName: "抖音", platform: "douyin" });
      }
    }
  } finally {
    page.off("response", onResponse);
  }
  return [...found.values()].slice(0, cfg.perQuery);
}

/* ------------------------------------------------------------------ *
 * 小红书
 * ------------------------------------------------------------------ */

function mapNote(n) {
  const card = n?.note_card;
  if (!n?.id || !card) return null;
  const title = String(card.display_title || card.title || "").trim();
  const info = card.interact_info || {};
  const token = n.xsec_token ? `?xsec_token=${encodeURIComponent(n.xsec_token)}&xsec_source=pc_search` : "";
  return {
    url: `https://www.xiaohongshu.com/explore/${n.id}${token}`,
    title: title || "小红书笔记",
    summary: String(card.desc || "").slice(0, 1000) || null,
    author: card.user?.nickname || card.user?.nick_name || null,
    siteName: "小红书",
    imageUrl: card.cover?.url_default || card.cover?.url || null,
    platform: "xhs",
    metrics: { likes: parseCount(info.liked_count), collects: parseCount(info.collected_count), comments: parseCount(info.comment_count), shares: parseCount(info.shared_count) },
    raw: { noteId: n.id, type: card.type || null },
  };
}

async function searchXhs(page, query, opts = DEFAULT_OPTIONS) {
  const found = new Map();
  const onResponse = async (res) => {
    if (!res.url().includes("/api/sns/web/v1/search/notes")) return;
    try {
      const json = await res.json();
      for (const n of json?.data?.items || []) {
        if (n.model_type && n.model_type !== "note") continue;
        const it = mapNote(n);
        if (it && !found.has(it.url)) found.set(it.url, it);
      }
    } catch {
      /* 忽略 */
    }
  };
  page.on("response", onResponse);
  try {
    await page.goto(`https://www.xiaohongshu.com/search_result?keyword=${encodeURIComponent(query)}&source=web_search_result_notes`, { waitUntil: "domcontentloaded", timeout: 45_000 });
    await jitter(3500, 5500);
    const blocked = await blockedReason(page, "xhs");
    if (blocked) throw blockedError(blocked);
    // 切到「最新」排序（找不到就保持默认）
    if (opts.sort === "latest") {
      await page.locator("text=最新").first().click({ timeout: 2500 }).catch(() => undefined);
      await jitter(2000, 3500);
    }
    // 发布时间：页面上有「筛选」面板时点对应的选项（找不到就跳过，后面按发布时间再筛）
    const label = { 1: "一天内", 7: "一周内", 180: "半年内" }[opts.within];
    if (label && (await page.locator("text=筛选").first().click({ timeout: 2500 }).then(() => true, () => false))) {
      await jitter(800, 1500);
      await page.locator(`text=${label}`).first().click({ timeout: 2500 }).catch(() => undefined);
      await jitter(1500, 2500);
      await page.keyboard.press("Escape").catch(() => undefined);
    }
    for (let i = 0; i < 3 && found.size < cfg.perQuery; i += 1) {
      await page.mouse.wheel(0, 1600 + Math.random() * 500);
      await jitter(1500, 2600);
    }
    if (!found.size) {
      const cards = await page.evaluate(() =>
        Array.from(document.querySelectorAll("section.note-item")).map((c) => {
          const a = c.querySelector('a.cover, a[href*="/explore/"], a[href*="/search_result/"]');
          const t = c.querySelector(".title span, .footer .title, .title");
          const au = c.querySelector(".author .name, .name");
          const like = c.querySelector(".like-wrapper .count, .count");
          return { url: a?.href || "", title: (t?.textContent || "").trim(), author: (au?.textContent || "").trim(), likes: (like?.textContent || "").trim() };
        }),
      );
      for (const c of cards) {
        if (!c.url || !c.title || found.has(c.url)) continue;
        found.set(c.url, { url: c.url, title: c.title, author: c.author || null, siteName: "小红书", platform: "xhs", metrics: { likes: parseCount(c.likes) } });
      }
    }
  } finally {
    page.off("response", onResponse);
  }
  return [...found.values()].slice(0, cfg.perQuery);
}

/* ------------------------------------------------------------------ *
 * 黑猫投诉：要登录（微博账号）才能搜。读搜索页自己加载的结果，读不到时退回读页面上的投诉卡片
 * ------------------------------------------------------------------ */

/** 搜索页：t=1 搜投诉 */
function heimaoSearchUrl(query) {
  return `https://tousu.sina.com.cn/index/search/?keywords=${encodeURIComponent(query)}&t=1`;
}

/** 「//tousu.sina.com.cn/complaint/view/17…/」→ 完整的 https 链接；只有编号时拼出来 */
function heimaoUrl(url, sn) {
  const s = String(url ?? "").trim();
  if (s.startsWith("//")) return `https:${s}`;
  if (/^https?:\/\//i.test(s)) return s.replace(/^http:/i, "https:");
  if (s.startsWith("/")) return `https://tousu.sina.com.cn${s}`;
  return /^\d{6,}$/.test(String(sn ?? "")) ? `https://tousu.sina.com.cn/complaint/view/${sn}/` : null;
}

const COMPLAINT_URL = /^https:\/\/tousu\.sina\.com\.cn\/complaint\/view\/\d+/;

/** 投诉对象、诉求、金额、进度拼在摘要前面：AI 研判和列表里一眼能看到告的是谁、要什么 */
function complaintFacts(pairs) {
  return pairs
    .map(([k, v]) => [k, stripTags(v)])
    .filter(([, v]) => v)
    .map(([k, v]) => `${k}：${v}`)
    .join("；");
}

/** 接口返回里的一条投诉：{ main: { title, summary, url, sn, timestamp, cotitle, appeal, cost, status }, author: { title } } */
function mapComplaint(entry) {
  const m = entry?.main && typeof entry.main === "object" ? entry.main : null;
  if (!m) return null;
  const url = heimaoUrl(m.url, m.sn);
  const title = stripTags(m.title);
  if (!url || !COMPLAINT_URL.test(url) || !title) return null;
  const cost = stripTags(m.cost);
  const facts = complaintFacts([
    ["投诉对象", m.cotitle ?? m.co_title ?? m.company_name],
    ["诉求", m.appeal],
    // 纯数字补上「元」，0 元就不写了
    ["涉诉金额", /^\d+(\.\d+)?$/.test(cost) ? (Number(cost) > 0 ? `${cost} 元` : null) : cost],
    // 进度是文字时才带上（有的接口给的是数字代码）
    ["进度", typeof m.status === "string" && !/^\d+$/.test(m.status.trim()) ? m.status : null],
  ]);
  const text = stripTags(m.summary ?? m.content);
  return {
    url,
    title: title.slice(0, 120),
    summary: [facts, text].filter(Boolean).join("\n").slice(0, 1000) || null,
    author: stripTags(entry.author?.title ?? entry.author?.nickname ?? entry.author?.name) || null,
    siteName: "黑猫投诉",
    publishedAt: parseTime(m.timestamp ?? m.created_at ?? m.time),
    platform: "complaint",
    raw: { sn: m.sn ? String(m.sn) : null },
  };
}

/** 接口返回里的投诉列表（搜索接口、商家投诉接口的层级不一样，按形状找） */
function complaintsFromJson(json) {
  const isComplaint = (x) => Boolean(x && typeof x === "object" && x.main && typeof x.main === "object" && x.main.title && (x.main.url || x.main.sn));
  return findList(json, isComplaint).map(mapComplaint).filter(Boolean);
}

/** 页面上的一张投诉卡片：指向 /complaint/view/ 的链接里有标题、摘要、作者、时间和「[投诉对象]…」「[投诉要求]…」 */
function complaintFromCard(c, now = Date.now()) {
  const url = heimaoUrl(c?.url);
  const title = stripTags(c?.title);
  if (!url || !COMPLAINT_URL.test(url) || !title) return null;
  const facts = (c.facts || [])
    .map((f) => stripTags(f).replace(/^\[([^\]]{2,8})\]\s*/, "$1：").replace(/^投诉要求：/, "诉求："))
    .filter((f) => /^[^：]{2,8}：./.test(f))
    .join("；");
  return {
    url,
    title: title.slice(0, 120),
    summary: [facts, stripTags(c.summary)].filter(Boolean).join("\n").slice(0, 1000) || null,
    author: stripTags(c.author) || null,
    siteName: "黑猫投诉",
    publishedAt: parseTime(c.time, now),
    platform: "complaint",
  };
}

const sameQuery = (a, b) => String(a ?? "").replace(/\s+/g, " ").trim() === String(b ?? "").replace(/\s+/g, " ").trim();

async function searchHeimao(page, query) {
  const found = new Map();
  const onResponse = async (res) => {
    const u = res.url();
    if (!/^https?:\/\/tousu\.sina\.com\.cn\/api\//.test(u)) return;
    // 只要这次搜索的结果：侧栏「热门投诉」之类的接口不带搜索词，里面的投诉和项目无关
    let kw = null;
    try {
      kw = new URL(u).searchParams.get("keywords");
    } catch {
      /* 忽略 */
    }
    if (!sameQuery(kw, query)) return;
    try {
      const data = parseLooseJson(await res.text());
      dumpDebug("heimao", u, data);
      for (const it of complaintsFromJson(data)) if (!found.has(it.url)) found.set(it.url, it);
    } catch {
      /* 已释放的响应 */
    }
  };
  page.on("response", onResponse);
  try {
    await page.goto(heimaoSearchUrl(query), { waitUntil: "domcontentloaded", timeout: 45_000 });
    await jitter(3500, 5500);
    const blocked = await blockedReason(page, "heimao");
    if (blocked) throw blockedError(blocked);
    await waitUntil(() => found.size > 0, 6000);
    await page.mouse.wheel(0, 1400 + Math.random() * 400);
    await jitter(1500, 2500);
    // 第一页满了再看一页（第一页不满说明没有更多了）
    if (found.size >= 10 && found.size < cfg.perQuery) {
      const n = found.size;
      if (await clickFirst(page, ["text=下一页", "a.next", ".pagination .next"])) await waitUntil(() => found.size > n, 6000);
    }
    if (!found.size) {
      // 退回读页面上的投诉卡片；跳过隐藏的（页面里有给搜索引擎看的「最新投诉」列表，和这次搜索无关）
      const cards = await page.evaluate(() =>
        Array.from(document.querySelectorAll('a[href*="/complaint/view/"]'))
          .filter((a) => a.offsetParent !== null && !a.closest(".seo_data_list"))
          .map((a) => {
            const q = (sel) => (a.querySelector(sel)?.textContent || "").trim();
            return {
              url: a.getAttribute("href") || "",
              title: q("h1, h2, h3, .title") || (a.textContent || "").trim().split("\n")[0],
              summary: q("p"),
              author: q(".name"),
              time: q(".time"),
              facts: Array.from(a.querySelectorAll("li")).map((li) => (li.textContent || "").trim()),
            };
          }),
      );
      // 卡片里至少要出现一个搜索词，免得把推荐位上的投诉当成搜索结果
      const words = query.split(/\s+/).filter(Boolean);
      for (const c of cards) {
        const it = complaintFromCard(c);
        if (!it || found.has(it.url)) continue;
        if (!words.some((w) => `${it.title} ${it.summary ?? ""}`.includes(w))) continue;
        found.set(it.url, it);
      }
    }
  } finally {
    page.off("response", onResponse);
  }
  return [...found.values()].slice(0, cfg.perQuery);
}

const SEARCH = { douyin: searchDouyin, xhs: searchXhs, heimao: searchHeimao };

/* ------------------------------------------------------------------ *
 * 携程点评：打开项目里填的景点页，切到「时间排序」，读页面自己加载的点评；往后翻几页，读到已经入库的就停
 * ------------------------------------------------------------------ */

/** 一条点评的链接：景点页 + commentId（打开就是景点页；携程没有单条点评的公开页面），用来去重 */
function ctripReviewUrl(pageUrl, id) {
  return `${String(pageUrl).split(/[?#]/)[0]}?commentId=${encodeURIComponent(String(id))}`;
}

const TEXT_KEYS = ["content", "commentContent", "commentText", "text"];
const ID_KEYS = ["commentId", "commentID", "id"];
const SCORE_KEYS = ["score", "commentScore", "rating", "star", "totalScore", "userScore"];
const TIME_KEYS = ["publishTime", "commentTime", "createTime", "publishDate", "createDate", "submitTime"];

function pick(o, keys) {
  for (const k of keys) {
    const v = o?.[k];
    if (v !== undefined && v !== null && v !== "") return v;
  }
  return undefined;
}

/** 像一条点评：有正文、有编号，还有打分或时间 */
function isReviewLike(o) {
  if (!o || typeof o !== "object" || Array.isArray(o)) return false;
  const text = pick(o, TEXT_KEYS);
  return typeof text === "string" && text.trim().length >= 2 && pick(o, ID_KEYS) !== undefined && (pick(o, SCORE_KEYS) !== undefined || pick(o, TIME_KEYS) !== undefined);
}

/** 1–5 分（可能有半分）；别的刻度认不出就不要 */
function ratingOf(v) {
  const n = typeof v === "number" ? v : Number.parseFloat(String(v ?? ""));
  return Number.isFinite(n) && n > 0 && n <= 5 ? n : undefined;
}

/** 点评的打分和「有用」数，没有的不带 */
function reviewMetrics(rating, likes) {
  const out = {};
  if (rating !== undefined) out.rating = rating;
  if (Number.isFinite(likes) && likes > 0) out.likes = likes;
  return out;
}

function mapCtripReview(c, pageUrl) {
  const id = pick(c, ID_KEYS);
  const text = String(pick(c, TEXT_KEYS) ?? "").replace(/\s+/g, " ").trim();
  if (id === undefined || !text) return null;
  const user = c.userInfo || c.user || {};
  return {
    url: ctripReviewUrl(pageUrl, id),
    title: firstSentence(text, 60),
    summary: text.slice(0, 1000),
    content: text,
    author: user.userNick || user.nickName || user.nickname || c.userNick || c.nickName || c.userName || null,
    siteName: "携程",
    publishedAt: parseTime(pick(c, TIME_KEYS)),
    platform: "review",
    metrics: reviewMetrics(ratingOf(pick(c, SCORE_KEYS)), Number(c.usefulCount ?? c.likeCount ?? c.praiseCount)),
    raw: { commentId: String(id), ip: c.ipLocatedName || c.ipLocation || null },
  };
}

function reviewsFromJson(json, pageUrl) {
  return findList(json, isReviewLike).map((c) => mapCtripReview(c, pageUrl)).filter(Boolean);
}

/** 页面上的一条点评（接口读不到时用）：没有编号，用作者、时间和开头一段算一个 */
function reviewFromCard(c, pageUrl, now = Date.now()) {
  const text = String(c?.text ?? "").replace(/\s+/g, " ").trim();
  if (!text) return null;
  const id = `h${createHash("sha1").update(`${c.user ?? ""}|${c.time ?? ""}|${text.slice(0, 80)}`).digest("hex").slice(0, 16)}`;
  return {
    url: ctripReviewUrl(pageUrl, id),
    title: firstSentence(text, 60),
    summary: text.slice(0, 1000),
    content: text,
    author: String(c.user ?? "").trim() || null,
    siteName: "携程",
    publishedAt: parseTime(c.time, now),
    platform: "review",
    metrics: reviewMetrics(ratingOf((/(\d(?:\.\d)?)\s*分/.exec(String(c.score ?? "")) || [])[1])),
  };
}

/** 景点名：页面标题「九寨沟风景区攻略,九寨沟风景区门票/游玩攻略/…【携程攻略】」或 h1 */
function poiNameOf(h1, title) {
  const h = String(h1 ?? "").replace(/\s+/g, " ").trim();
  if (h && h.length <= 40) return h;
  const t = String(title ?? "").split(/[,，【_|]/)[0].replace(/攻略$/, "").trim();
  return t && t.length <= 40 ? t : null;
}

async function collectCtrip(page, pageUrl, opts = DEFAULT_OPTIONS) {
  const batches = [];
  const onResponse = async (res) => {
    const u = res.url();
    if (!/^https?:\/\/[^/]*\.ctrip\.com\/restapi\//i.test(u) || !/comment/i.test(u)) return;
    try {
      const data = parseLooseJson(await res.text());
      dumpDebug("ctrip", u, data);
      const list = reviewsFromJson(data, pageUrl);
      if (list.length) batches.push(list);
    } catch {
      /* 已释放的响应 */
    }
  };
  page.on("response", onResponse);
  let name = null;
  try {
    await page.goto(pageUrl, { waitUntil: "domcontentloaded", timeout: 45_000 });
    await jitter(4000, 6000);
    const blocked = await blockedReason(page, "ctrip");
    if (blocked) throw blockedError(blocked);
    const head = await page.evaluate(() => ({ h1: document.querySelector("h1")?.textContent || "", title: document.title })).catch(() => ({}));
    name = poiNameOf(head.h1, head.title);
    // 滚到点评区，页面这时才去加载点评
    const module = page.locator("#commentModule").first();
    if (await module.count()) await module.scrollIntoViewIfNeeded({ timeout: 5000 }).catch(() => undefined);
    else await page.mouse.wheel(0, 2400);
    await jitter(2500, 4000);
    // 按时间排序（找不到就按页面默认的排序读，后面再按时间范围筛）
    let n = batches.length;
    const sorted = await clickFirst(page, ["#commentModule >> text=时间排序", "text=时间排序"]);
    if (sorted) await waitUntil(() => batches.length > n, 8000);
    else log(`  [携程] ${name ?? pageUrl}：页面上没找到「时间排序」，按默认排序读取`);
    await jitter(1500, 3000);
    // 往后翻页：这一页已经有时间范围以外的、或者要回传的全都入库过了，就不再翻
    const since = opts.within ? Date.now() - opts.within * 86_400_000 : 0;
    for (let i = 1; i < cfg.reviewPages; i += 1) {
      const last = batches.at(-1) ?? [];
      if (!last.length) break;
      if (since && last.some((it) => it.publishedAt && Date.parse(it.publishedAt) < since)) break;
      const wanted = lowOnlyFilter(last, opts.lowOnly);
      if (sorted && wanted.length && !(await anyUnseen(wanted))) break;
      n = batches.length;
      if (!(await clickFirst(page, ["#commentModule li.ant-pagination-next:not(.ant-pagination-disabled)", "#commentModule >> text=下一页"]))) break;
      if (!(await waitUntil(() => batches.length > n, 8000))) break;
      await jitter(3000, 6000);
    }
    // 只要中差评时再看一眼「差评」标签：最新的差评可能在翻过的几页以外
    if (opts.lowOnly) {
      n = batches.length;
      if (await clickFirst(page, ["#commentModule >> text=/^差评\\s*[(（]?\\d*[)）]?$/"])) {
        await waitUntil(() => batches.length > n, 8000);
        await jitter(1500, 3000);
      }
    }
    if (!batches.length) {
      // 接口没读到：退回读页面上的点评
      const cards = await page.evaluate(() => {
        const root = document.querySelector("#commentModule") || document.body;
        return Array.from(root.querySelectorAll(".commentDetail")).map((d) => {
          let card = d.parentElement;
          for (let i = 0; i < 4 && card && !card.querySelector(".commentTime"); i += 1) card = card.parentElement;
          const q = (sel) => (card?.querySelector(sel)?.textContent || "").trim();
          return { text: (d.textContent || "").trim(), time: q(".commentTime"), user: q(".userName") || q("[class*=userName]"), score: q(".averageScore") || q("[class*=score]") };
        });
      });
      const list = cards.map((c) => reviewFromCard(c, pageUrl)).filter(Boolean);
      if (list.length) batches.push(list);
      else log(`  [携程] ${name ?? pageUrl}：没读到点评，页面可能改版了。设置 DEBUG_DIR=某个目录再跑一轮（桌面版：在窗口里打开「保存排查数据」），把目录里的文件发给开发人员`);
    }
  } finally {
    page.off("response", onResponse);
  }
  const all = new Map();
  for (const it of batches.flat()) if (!all.has(it.url)) all.set(it.url, it);
  return { name, items: [...all.values()] };
}

/** 按页面采集的平台：打开项目里填的页面 */
const PAGES = { ctrip: collectCtrip };

/* ------------------------------------------------------------------ *
 * 热门评论：只给新内容打开详情页，读页面自己加载的评论（签名由页面脚本计算，不做任何破解）
 * ------------------------------------------------------------------ */

function douyinComments(json) {
  const list = Array.isArray(json?.comments) ? json.comments : [];
  return list
    .map((c) => ({ text: String(c?.text || "").trim(), likes: Number(c?.digg_count) || 0, author: c?.user?.nickname || null, ip: c?.ip_label || null }))
    .filter((c) => c.text);
}

function xhsComments(json) {
  const list = Array.isArray(json?.data?.comments) ? json.data.comments : [];
  return list
    .map((c) => ({ text: String(c?.content || "").trim(), likes: parseCount(c?.like_count) ?? 0, author: c?.user_info?.nickname || null, ip: c?.ip_location || null }))
    .filter((c) => c.text);
}

const COMMENT_API = { douyin: /\/aweme\/v1\/web\/comment\/list\//, xhs: /\/api\/sns\/web\/v2\/comment\/page/ };
const PARSE_COMMENTS = { douyin: douyinComments, xhs: xhsComments };

/** 去重后按点赞从高到低取前 limit 条 */
function topComments(list, limit) {
  const seen = new Set();
  return list
    .filter((c) => !seen.has(c.text) && seen.add(c.text))
    .sort((a, b) => b.likes - a.likes)
    .slice(0, limit);
}

async function fetchComments(page, site, item, limit) {
  const got = [];
  const onResponse = async (res) => {
    if (!COMMENT_API[site].test(res.url())) return;
    try {
      got.push(...PARSE_COMMENTS[site](await res.json()));
    } catch {
      /* 忽略 */
    }
  };
  page.on("response", onResponse);
  try {
    await page.goto(item.url, { waitUntil: "domcontentloaded", timeout: 45_000 });
    await jitter(4000, 6500);
    const blocked = await blockedReason(page, site);
    if (blocked) throw blockedError(blocked);
    if (!got.length) {
      // 评论区在下面时滚一下，让页面去加载
      await page.mouse.wheel(0, 900);
      await jitter(2500, 4000);
    }
  } finally {
    page.off("response", onResponse);
  }
  return topComments(got, limit);
}

/** 给新内容带上热门评论；返回遇到的拦截原因（遇到就不再打开详情页，已经抓到的照常回传） */
async function addComments(page, site, items, limit, signal) {
  const candidates = items.filter((it) => (it.metrics?.comments ?? 1) > 0);
  if (!candidates.length || !cfg.detailPerQuery) return null;
  let unseen;
  try {
    const r = await call("/open/v1/collector/unseen", { method: "POST", body: JSON.stringify({ urls: candidates.map((it) => it.url) }) });
    unseen = new Set(r?.data?.unseen ?? []);
  } catch (err) {
    log(`  查询哪些是新内容失败，这次不带评论：${err.message}`);
    return null;
  }
  const picks = candidates
    .filter((it) => unseen.has(it.url))
    .sort((a, b) => (b.metrics?.comments ?? 0) - (a.metrics?.comments ?? 0))
    .slice(0, cfg.detailPerQuery);
  for (const it of picks) {
    await jitter(8000, 15000, signal);
    if (signal?.aborted) return null;
    try {
      it.comments = await fetchComments(page, site, it, limit);
      log(`  [${siteName(site)}]「${it.title.slice(0, 24)}」带回 ${it.comments.length} 条热门评论`);
    } catch (err) {
      if (err.blocked) return err.message;
      log(`  [${siteName(site)}]「${it.title.slice(0, 24)}」评论没读到：${err.message}`);
    }
  }
  return null;
}

/* ------------------------------------------------------------------ *
 * 登录与采集
 * ------------------------------------------------------------------ */

export const SITES = {
  douyin: { name: "抖音", home: "https://www.douyin.com/", tip: "请在窗口里扫码登录抖音" },
  xhs: { name: "小红书", home: "https://www.xiaohongshu.com/explore", tip: "请在窗口里扫码登录小红书" },
  heimao: { name: "黑猫投诉", home: heimaoSearchUrl("景区"), tip: "黑猫投诉要用微博账号登录：请在窗口里扫码登录微博，回到黑猫投诉的搜索页就好" },
  ctrip: { name: "携程", home: "https://you.ctrip.com/", tip: "可以在窗口里登录携程账号（不登录也能看点评，登录后验证少一些）；出现滑块验证就在窗口里拖一下" },
};

/** 正在用浏览器资料的平台：collect = 正在采集，login = 登录窗口开着（同一个资料目录同时只能开一个浏览器） */
const busy = new Map();
/** 正在采集的浏览器：停止本轮时直接关掉 */
const laneContexts = new Set();
/** 测试用：换成模拟的浏览器和平台（不用真的打开网页） */
const testHooks = { openContext: null, search: null, pages: null };

export function busySites() {
  return Object.fromEntries(busy);
}

/** 各平台最近一次采集的状态（随心跳上报）；桌面版显示在窗口里 */
export function siteStatuses() {
  return { ...siteStatus };
}

/**
 * 打开这个平台的浏览器让人登录或手动过验证，关掉浏览器窗口就结束。
 * onOpen：窗口打开后调用（桌面版据此告诉用户「窗口已打开」）。
 */
const LOGIN_EXTRA = {
  kuaishou: { name: "快手", home: "https://www.kuaishou.com/", tip: "请扫码或用手机号登录快手" },
};

export async function login(site, { onOpen } = {}) {
  const s = SITES[site] || LOGIN_EXTRA[site];
  if (!s) throw new Error(`用法：node scripts/local-collector.mjs login ${[...Object.keys(SITES), ...Object.keys(LOGIN_EXTRA)].join("|")}`);
  if (busy.get(site) === "login") throw new Error(`${s.name}的浏览器窗口已经开着了`);
  if (busy.get(site) === "collect") throw new Error(`${s.name}正在采集，等这个平台采完再登录（或者先停止本轮）`);
  busy.set(site, "login");
  try {
    log(`打开浏览器（${s.name}）。${s.tip}。完成后关闭浏览器窗口即可。`);
    const ctx = await (testHooks.openContext ?? openContext)(site, false);
    const closed = new Promise((resolve) => ctx.on("close", resolve));
    const page = ctx.pages()[0] || (await ctx.newPage());
    await page.goto(s.home, { waitUntil: "domcontentloaded", timeout: 45_000 }).catch(() => undefined);
    onOpen?.();
    await closed;
    log(`${s.name}的浏览器已关闭，登录状态保存在这台电脑上`);
  } finally {
    busy.delete(site);
  }
}

/** 一个任务要做的几件事：搜索型平台是一个个搜索词，携程是一个个景点页 */
function taskUnits(task) {
  if ((testHooks.pages ?? PAGES)[task.site]) return (Array.isArray(task.pages) ? task.pages : []).filter((u) => typeof u === "string").map((page) => ({ page }));
  if ((testHooks.search ?? SEARCH)[task.site]) return (Array.isArray(task.queries) ? task.queries : []).map((query) => ({ query }));
  return [];
}

/** 采集状态（桌面版显示用）：round = 正在进行的一轮，各平台的进度；lastRound = 上一轮的结果 */
export const state = { running: false, round: null, lastRound: null };
let roundAbort = null;

/** 同时跑 limit 个，哪个平台采完了就接着开下一个 */
async function runLanes(items, limit, task) {
  let next = 0;
  const lane = async () => {
    while (next < items.length) await task(items[next++]);
  };
  await Promise.all(Array.from({ length: Math.min(Math.max(1, limit), items.length) }, lane));
}

/**
 * 跑一轮：取任务 → 按平台分开 → 几个平台同时采（每个平台一个浏览器窗口，平台内部一个接一个、随机等待）。
 * sites：只采这几个平台（桌面版登录后「试采一次」用）。
 */
export async function runOnce({ sites: only = null } = {}) {
  if (!isConfigured()) {
    throw new Error(cfg.kind === "app" ? "请先填写舆情系统地址和接入密钥" : "请设置环境变量 SERVER_URL 和 API_KEY（可以写在项目根目录的 .env.collector 里）");
  }
  if (state.running) throw new Error("上一轮还没结束");
  const ac = new AbortController();
  roundAbort = ac;
  state.running = true;
  const startedAt = new Date().toISOString();
  const summary = { searches: 0, items: 0, inserted: 0, matched: 0, failed: 0 };
  try {
    if (!enabledSites().length) {
      log("这台电脑没有勾选要采集的平台");
      return summary;
    }
    const tasks = (await fetchTasks()).filter((t) => (!only || only.includes(t.site)) && taskUnits(t).length);
    if (!tasks.length) {
      log(only ? `${only.map(siteName).join("、")}没有需要采集的任务` : "没有需要采集的任务（项目里关掉了这些平台、没填携程景点页，或者还没有项目）");
      return summary;
    }
    const bySite = new Map();
    for (const t of tasks) bySite.set(t.site, [...(bySite.get(t.site) ?? []), t]);
    const order = [...bySite.keys()].sort((a, b) => Object.keys(SITE_INFO).indexOf(a) - Object.keys(SITE_INFO).indexOf(b));
    state.round = {
      startedAt,
      sites: Object.fromEntries(order.map((s) => [s, { state: "waiting", done: 0, total: bySite.get(s).reduce((n, t) => n + taskUnits(t).length, 0), current: null, items: 0, inserted: 0, error: null }])),
    };
    const lanes = Math.min(cfg.parallel, order.length);
    log(
      `本轮任务：${tasks.length} 个（${[...new Set(tasks.map((t) => t.projectName))].join("、")}），` +
        `${order.map(siteName).join("、")}${order.length > 1 ? (lanes > 1 ? `，${lanes === order.length ? "同时" : `最多 ${lanes} 个平台同时`}采集` : "，一个平台采完再采下一个") : ""}`,
    );
    await runLanes(order, lanes, (site) => runSite(site, bySite.get(site), summary, ac.signal));
    log(`本轮结束${ac.signal.aborted ? "（已手动停止）" : ""}：搜索或打开页面 ${summary.searches} 次，抓到 ${summary.items} 条，新增 ${summary.inserted}，命中项目 ${summary.matched}，失败 ${summary.failed}`);
    return summary;
  } finally {
    state.lastRound = { ...summary, startedAt, endedAt: new Date().toISOString(), stopped: ac.signal.aborted, sites: state.round?.sites ?? {} };
    state.round = null;
    state.running = false;
    roundAbort = null;
    await heartbeat();
  }
}

/** 停止本轮：关掉正在采集的浏览器（登录窗口不动），已经抓到的照常回传 */
export function stopRound() {
  if (!roundAbort) return false;
  roundAbort.abort();
  for (const ctx of laneContexts) void ctx.close().catch(() => undefined);
  log("正在停止本轮采集……");
  return true;
}

/** 一个平台的一轮：自己的浏览器窗口，搜索词 / 景点页一个接一个，遇到登录失效或验证码就停下这个平台 */
async function runSite(site, tasks, summary, signal) {
  const lane = state.round.sites[site];
  if (signal.aborted) {
    lane.state = "stopped";
    return;
  }
  if (busy.has(site)) {
    lane.state = "skipped";
    lane.error = "登录窗口还开着";
    log(`[${siteName(site)}] 登录窗口还开着，本轮跳过（关掉登录窗口后，下一轮照常采集）`);
    return;
  }
  busy.set(site, "collect");
  lane.state = "running";
  let ctx = null;
  try {
    try {
      ctx = await (testHooks.openContext ?? openContext)(site, cfg.headless);
    } catch (err) {
      lane.state = "failed";
      lane.error = err.message;
      summary.failed += 1;
      log(`[${siteName(site)}] 打不开浏览器：${err.message}`);
      return;
    }
    laneContexts.add(ctx);
    if (signal.aborted) return;
    const page = ctx.pages()[0] || (await ctx.newPage());
    const search = (testHooks.search ?? SEARCH)[site];
    const openPage = (testHooks.pages ?? PAGES)[site];
    for (const task of tasks) {
      const opts = taskOptions(task);
      for (const unit of taskUnits(task)) {
        if (signal.aborted) return;
        let label = unit.page ?? `「${unit.query}」`;
        lane.current = `${task.projectName} ${label}`;
        try {
          let items;
          let query = unit.query ?? null;
          let blockedAt = null;
          if (unit.page) {
            const r = await openPage(page, unit.page, opts);
            items = withinWindow(lowOnlyFilter(r.items, opts.lowOnly), opts.within);
            query = r.name ? r.name.slice(0, 60) : null;
            if (r.name) label = `「${r.name}」景点页`;
          } else {
            items = withinWindow(await search(page, unit.query, opts), opts.within);
            blockedAt = opts.comments > 0 && COMMENT_API[site] ? await addComments(page, site, items, opts.comments, signal) : null;
          }
          siteStatus[site] = { ok: true, error: null, at: new Date().toISOString() };
          const r = await push(task, query, items);
          summary.searches += 1;
          summary.items += items.length;
          summary.inserted += r?.inserted ?? 0;
          summary.matched += r?.matched ?? 0;
          lane.items += items.length;
          lane.inserted += r?.inserted ?? 0;
          log(`[${siteName(site)}] ${task.projectName} ${label} 抓到 ${items.length} 条，新增 ${r?.inserted ?? 0}，命中 ${r?.matched ?? 0}`);
          // 打开详情页时遇到验证或登录失效：搜到的已经回传了，再按拦截处理（本轮停止这个平台）
          if (blockedAt) throw blockedError(blockedAt);
        } catch (err) {
          if (signal.aborted) return;
          summary.failed += 1;
          log(`[${siteName(site)}] ${task.projectName} ${label} 失败：${err.message}`);
          if (err.blocked) {
            lane.state = "blocked";
            lane.error = err.message;
            siteStatus[site] = { ok: false, error: err.message, at: new Date().toISOString() };
            void heartbeat();
            log(`[${siteName(site)}] ${err.message}，本轮停止采集这个平台。${cfg.kind === "app" ? `请在采集器窗口里点「${siteName(site)}」后面的「登录」` : `请运行 login ${site}`}，重新登录或手动完成验证。`);
            return;
          }
        }
        lane.done += 1;
        await jitter(10_000, 25_000, signal);
      }
    }
    lane.state = "done";
  } finally {
    lane.current = null;
    if (signal.aborted && lane.state === "running") lane.state = "stopped";
    if (ctx) {
      laneContexts.delete(ctx);
      await ctx.close().catch(() => undefined);
    }
    busy.delete(site);
  }
}

/* ------------------------------------------------------------------ *
 * 定时采集：每 intervalHours 小时一轮（前后随机浮动 10%），每 10 分钟一次心跳
 * ------------------------------------------------------------------ */

/** active：常驻运行中；paused：暂停定时采集（心跳照发，手动采集照样能用） */
export const schedule = { active: false, paused: false, nextRunAt: null, lastRunAt: null };
let planTimer = null;
let heartbeatTimer = null;
let onRoundEnd = null;

function planNext(delayMs) {
  clearTimeout(planTimer);
  if (!schedule.active) return;
  const ms = Math.min(Math.max(Math.round(delayMs), 1000), 2_000_000_000);
  schedule.nextRunAt = new Date(Date.now() + ms).toISOString();
  planTimer = setTimeout(() => void scheduledRound(), ms);
}

/** 按上一轮的时间排下一轮；从没跑过（或已经过了点）的，firstDelayMs 后开始 */
function planFromLast(firstDelayMs) {
  const due = schedule.lastRunAt ? Date.parse(schedule.lastRunAt) + cfg.intervalHours * 3_600_000 : 0;
  planNext(Math.max(due - Date.now(), firstDelayMs));
}

async function scheduledRound() {
  if (schedule.paused || !isConfigured() || state.running) {
    planNext(Math.min(cfg.intervalHours * 3_600_000, 3_600_000));
    return;
  }
  await round(null);
}

/** 一轮没能开始（取不到任务：舆情系统重启、网络断了）时多久后再试，不用等满一个间隔 */
const RETRY_MS = 15 * 60_000;

async function round(only) {
  const planned = schedule.nextRunAt;
  clearTimeout(planTimer);
  schedule.nextRunAt = null;
  let failed = false;
  try {
    await runOnce({ sites: only });
  } catch (err) {
    failed = true;
    log(`本轮出错：${err.message}${only ? "" : "，15 分钟后再试"}`);
  }
  if (failed && !only) {
    planNext(Math.min(RETRY_MS, cfg.intervalHours * 3_600_000));
    return;
  }
  if (only) {
    // 只采了几个平台：不打乱原来的计划
    if (planned && Date.parse(planned) > Date.now()) planNext(Date.parse(planned) - Date.now());
    else planFromLast(60_000);
    return;
  }
  schedule.lastRunAt = new Date().toISOString();
  onRoundEnd?.(schedule.lastRunAt);
  const waitMs = cfg.intervalHours * 3_600_000 * (0.9 + Math.random() * 0.2);
  planNext(waitMs);
  if (schedule.active) log(`下一轮在 ${new Date(Date.now() + waitMs).toLocaleString("zh-CN", { hour12: false })}`);
}

/**
 * 开始常驻运行。lastRunAt：上一轮的时间（桌面版重启后接着原来的节奏，不会一开就采）；
 * firstDelayMs：从没跑过时多久后开始第一轮；onRoundEnd：一轮结束时调用（桌面版据此保存 lastRunAt）。
 */
export function startService({ lastRunAt = null, paused = false, firstDelayMs = 60_000, onRoundEnd: cb = null } = {}) {
  if (schedule.active) return;
  schedule.active = true;
  schedule.paused = Boolean(paused);
  schedule.lastRunAt = lastRunAt;
  onRoundEnd = cb;
  void heartbeat();
  heartbeatTimer = setInterval(() => void heartbeat(), HEARTBEAT_MINUTES * 60_000);
  planFromLast(firstDelayMs);
}

export function stopService() {
  schedule.active = false;
  schedule.nextRunAt = null;
  clearTimeout(planTimer);
  clearInterval(heartbeatTimer);
  stopRound();
}

/** 立即采一轮（sites：只采这几个平台）；不等它结束 */
export function runNow({ sites = null } = {}) {
  if (state.running) throw new Error("正在采集，等这一轮结束");
  if (!isConfigured()) throw new Error("请先填写舆情系统地址和接入密钥");
  const only = Array.isArray(sites) ? sites.filter((s) => s in SITE_INFO) : null;
  void round(only && only.length ? only : null);
}

export function setPaused(paused) {
  schedule.paused = Boolean(paused);
  void heartbeat();
}

/** 间隔改了：没在采集时按新间隔重排下一轮 */
export function reschedule() {
  if (schedule.active && !state.running) planFromLast(60_000);
}

/** 滚动页面及内部可滚动容器到底部；nudge=true 时先微微回滚再触底，唤醒懒加载观察器 */
async function scrollProfileBottom(page, nudge = false) {
  await page.evaluate((doNudge) => {
    const containers = [...document.querySelectorAll("div,ul,section,main")].filter((d) => {
      try {
        return d.scrollHeight > d.clientHeight + 200;
      } catch {
        return false;
      }
    });
    if (doNudge) {
      for (const d of containers) {
        try {
          d.scrollTop = Math.max(0, d.scrollTop - 400);
        } catch {
          /* ignore */
        }
      }
      window.scrollBy(0, -400);
    }
    for (const d of containers) {
      try {
        d.scrollTop = d.scrollHeight;
      } catch {
        /* ignore */
      }
    }
    window.scrollTo(0, document.body.scrollHeight);
  }, nudge);
  await page.mouse.wheel(0, 15_000);
}

/** 抓取单个抖音账号主页（遍历模式：适合西藏本地媒体，按时间窗滚动到 startMs 之前即停，忽略置顶旧视频） */
async function scrapeDouyinProfileTraverse(page, account, startMs, endMs) {
  const byUrl = new Map();
  let reqs = 0;
  let hasMore = 1;
  let minTs = Infinity;
  let notify = null;
  const waitResp = (ms) =>
    new Promise((resolve) => {
      const t = setTimeout(() => {
        notify = null;
        resolve(false);
      }, ms);
      notify = () => {
        clearTimeout(t);
        notify = null;
        resolve(true);
      };
    });

  const onResp = async (res) => {
    if (!res.url().includes("/aweme/v1/web/aweme/post/")) return;
    const j = await res.json().catch(() => null);
    if (!j) return;
    reqs += 1;
    hasMore = Number(j.has_more ?? 0);
    const list = Array.isArray(j.aweme_list) ? j.aweme_list : [];
    for (const aw of list) {
      const c = Number(aw?.create_time || 0) * 1000;
      if (c > 0 && !aw?.is_top && c < minTs) minTs = c;
      if (!c || c < startMs || c > endMs) continue;
      const item = mapAweme(aw);
      if (!item) continue;
      if (!item.author) item.author = account.name;
      byUrl.set(item.url, item);
    }
    if (notify) notify();
  };

  page.on("response", onResp);
  try {
    await page.goto(`https://www.douyin.com/user/${account.uid}`, { waitUntil: "domcontentloaded", timeout: 60_000 });
    await page.waitForTimeout(5_000);
    if (reqs === 0) {
      if (await isCaptchaVisible(page, "douyin")) {
        if (!(await waitForManualCaptcha(page, "douyin"))) throw blockedError("出现验证码");
      } else {
        const reason = await blockedReason(page, "douyin");
        if (reason) throw blockedError(reason);
      }
    }
    let rnd = 0;
    let idle = 0;
    let lastReqs = -1;
    while (idle < 20) {
      rnd += 1;
      const p = waitResp(2_500);
      await scrollProfileBottom(page, idle >= 3);
      await p;
      if (minTs < startMs) break;
      if (reqs === lastReqs) {
        idle += 1;
        if (idle === 5 || idle === 12) {
          if (await isCaptchaVisible(page, "douyin")) {
            if (await waitForManualCaptcha(page, "douyin")) {
              idle = 0;
              continue;
            }
            throw blockedError("出现验证码");
          }
          const reason = await blockedReason(page, "douyin");
          if (reason) throw blockedError(reason);
        }
      } else {
        idle = 0;
        lastReqs = reqs;
      }
      if (hasMore === 0 && idle >= 3) break;
      if (rnd % 20 === 0) {
        const earliest = Number.isFinite(minTs) ? new Date(minTs).toISOString().slice(0, 10) : "-";
        log(`[douyin-backfill] ${account.name}（遍历）第 ${rnd} 轮，请求 ${reqs} 次，窗内 ${byUrl.size} 条，最早非置顶 ${earliest}`);
      }
    }
  } finally {
    page.off("response", onResp);
  }
  return [...byUrl.values()];
}

/** 抓取单个抖音账号主页（站内搜索模式：适合新华社/人民日报/央视等全国大号，用「搜索 Ta 的作品」按核心涉藏词精准召回） */
async function scrapeDouyinProfileSearch(page, account, keywords, startMs, endMs) {
  const byUrl = new Map();
  let hasMore = 0;
  let notify = null;
  const waitResp = (ms) =>
    new Promise((resolve) => {
      const t = setTimeout(() => {
        notify = null;
        resolve(false);
      }, ms);
      notify = () => {
        clearTimeout(t);
        notify = null;
        resolve(true);
      };
    });

  const onResp = async (res) => {
    if (!res.url().includes("/aweme/v1/web/home/search/item/")) return;
    const j = await res.json().catch(() => null);
    if (!j) return;
    hasMore = Number(j.has_more ?? 0);
    const list = Array.isArray(j.aweme_list) ? j.aweme_list : [];
    for (const x of list) {
      const aw = x && typeof x.item === "object" ? x.item : x;
      const c = Number(aw?.create_time || 0) * 1000;
      if (!c || c < startMs || c > endMs) continue;
      const item = mapAweme(aw);
      if (!item) continue;
      if (!item.author) item.author = account.name;
      byUrl.set(item.url, item);
    }
    if (notify) notify();
  };

  page.on("response", onResp);
  let fallbackTraverse = false;
  try {
    await page.goto(`https://www.douyin.com/user/${account.uid}`, { waitUntil: "domcontentloaded", timeout: 60_000 });
    await page.waitForTimeout(5_000);
    if (await isCaptchaVisible(page, "douyin")) {
      if (!(await waitForManualCaptcha(page, "douyin"))) throw blockedError("出现验证码");
    } else {
      const initBlocked = await blockedReason(page, "douyin");
      if (initBlocked) throw blockedError(initBlocked);
    }

    const findSearchBox = async () => {
      const selectors = ['input[placeholder="搜索 Ta 的作品"]', 'input[placeholder*="搜索 Ta"]', 'input[placeholder*="搜作品"]'];
      for (let attempt = 0; attempt < 3; attempt += 1) {
        for (const sel of selectors) {
          const loc = page.locator(sel);
          if ((await loc.count().catch(() => 0)) > 0) return loc.first();
        }
        await page.waitForTimeout(1_200);
      }
      return null;
    };

    const firstBox = await findSearchBox();
    if (!firstBox) {
      log(`[douyin-backfill] ${account.name} 主页未找到「搜索 Ta 的作品」输入框，回退为主页时间窗遍历`);
      fallbackTraverse = true;
    } else {
      for (let ki = 0; ki < keywords.length; ki += 1) {
        const kw = keywords[ki];
        if (await isCaptchaVisible(page, "douyin")) {
          if (!(await waitForManualCaptcha(page, "douyin"))) throw blockedError("出现验证码");
        }
        const searchOnce = async () => {
          const box = (await findSearchBox()) || firstBox;
          await box.click();
          await box.fill("");
          await page.waitForTimeout(200);
          await box.type(kw, { delay: 40 });
          await page.waitForTimeout(350);
          hasMore = 0;
          const firstP = waitResp(6_000);
          await box.press("Enter");
          return firstP;
        };
        let got = await searchOnce();
        if (!got) {
          if (await isCaptchaVisible(page, "douyin")) {
            if (!(await waitForManualCaptcha(page, "douyin"))) throw blockedError("出现验证码");
            got = await searchOnce();
          } else {
            const reason = await blockedReason(page, "douyin");
            if (reason) throw blockedError(reason);
          }
        }
        let rnd = 0;
        while (rnd < 8 && hasMore !== 0) {
          rnd += 1;
          const p = waitResp(2_200);
          await scrollProfileBottom(page, rnd >= 2);
          const moreGot = await p;
          if (!moreGot) {
            if (await isCaptchaVisible(page, "douyin")) {
              if (await waitForManualCaptcha(page, "douyin")) continue;
              throw blockedError("出现验证码");
            }
            break;
          }
        }
        log(`[douyin-backfill] ${account.name} [${ki + 1}/${keywords.length}] 搜「${kw}」→ 累计窗内 ${byUrl.size} 条`);
        await jitter(5_000, 9_000);
      }
    }
  } finally {
    page.off("response", onResp);
  }
  if (fallbackTraverse) return scrapeDouyinProfileTraverse(page, account, startMs, endMs);
  return [...byUrl.values()];
}

/** 分批上报单个抖音账号的补采结果（每批最多 400 条，最后一批推进 done 进度） */
async function pushBackfillAccount(jobId, accountName, items, finished) {
  const CHUNK = 400;
  if (!items.length) {
    return call(`/open/v1/collector/backfills/${jobId}/progress`, {
      method: "POST",
      body: JSON.stringify({ items: [], accountName, cursor: accountName, advance: true, finished }),
    });
  }
  let res = null;
  for (let i = 0; i < items.length; i += CHUNK) {
    const last = i + CHUNK >= items.length;
    res = await call(`/open/v1/collector/backfills/${jobId}/progress`, {
      method: "POST",
      body: JSON.stringify({
        items: items.slice(i, i + CHUNK),
        accountName,
        cursor: accountName,
        advance: last,
        finished: last && finished,
      }),
    });
  }
  return res;
}

/** 快手单条作品 JSON → 统一 RawItem */
function mapKuaishouPhoto(feed, authorFallback) {
  const photo = feed?.photo && typeof feed.photo === "object" ? feed.photo : feed;
  const author = feed?.author && typeof feed.author === "object" ? feed.author : null;
  const id = String(photo?.id || photo?.photoId || "").trim();
  if (!id) return null;
  const caption = String(photo?.caption || photo?.originCaption || "").trim();
  const rawTs = Number(photo?.timestamp || 0);
  const tsMs = rawTs > 0 ? (rawTs < 1e12 ? rawTs * 1000 : rawTs) : 0;
  return {
    url: `https://www.kuaishou.com/short-video/${id}`,
    title: firstSentence(caption) || `快手视频 ${id}`,
    summary: caption.slice(0, 1000) || null,
    author: author?.name || photo?.userName || authorFallback || null,
    siteName: "快手",
    publishedAt: tsMs > 0 ? new Date(tsMs).toISOString() : null,
    imageUrl: photo?.coverUrl || photo?.photoUrl || null,
    platform: "kuaishou",
    metrics: {
      views: parseCount(photo?.viewCount),
      likes: parseCount(photo?.realLikeCount ?? photo?.likeCount),
      comments: parseCount(photo?.commentCount),
      shares: parseCount(photo?.shareCount),
      collects: parseCount(photo?.collectCount),
    },
    raw: {
      photoId: id,
      authorEid: author?.id || author?.eid || null,
      authorVerified: Boolean(author?.verified || author?.verifiedStatus?.verified || author?.verifiedDetail?.newVerified),
    },
  };
}

/** 快手专用平滑下滑：稳妥节奏，降低黑屏/服务器异常限流概率 */
async function scrollKuaishouSlowly(page, nudge = false) {
  if (nudge) {
    await page.mouse.wheel(0, -260).catch(() => undefined);
    await page.waitForTimeout(300);
  }
  for (let step = 0; step < 2; step += 1) {
    await page.mouse.wheel(0, 680 + Math.floor(Math.random() * 260)).catch(() => undefined);
    await page.waitForTimeout(350 + Math.floor(Math.random() * 220));
  }
  await page
    .evaluate(() => {
      const containers = [...document.querySelectorAll("div,ul,section,main")].filter((d) => {
        try {
          return d.scrollHeight > d.clientHeight + 200;
        } catch {
          return false;
        }
      });
      for (const d of containers) {
        try {
          d.scrollBy({ top: 1000, behavior: "smooth" });
        } catch {
          /* ignore */
        }
      }
      window.scrollBy({ top: 1000, behavior: "smooth" });
    })
    .catch(() => undefined);
}

/** 检测快手是否出现「黑屏 / 服务器异常 / 系统繁忙」软限流 */
async function isKuaishouServerError(page) {
  const txt = await page.evaluate(() => (document.body?.innerText || "").trim().slice(0, 1200)).catch(() => "");
  if (!txt) return true;
  return /服务器异常|网络异常|系统繁忙|请稍后再试|加载失败|服务不可用/.test(txt);
}

/** 抓取单个快手官方账号主页在 [startMs, endMs] 时间窗内的历史视频（拦截 /rest/v/profile/feed 与 /graphql） */
async function scrapeKuaishouProfile(page, account, startMs, endMs) {
  const byUrl = new Map();
  let reqs = 0;
  let pcursor = "";
  let minTs = Infinity;
  let notify = null;
  const waitResp = (ms) =>
    new Promise((resolve) => {
      const t = setTimeout(() => {
        notify = null;
        resolve(false);
      }, ms);
      notify = () => {
        clearTimeout(t);
        notify = null;
        resolve(true);
      };
    });

  const ingestFeeds = (feeds) => {
    for (const feed of feeds) {
      const photo = feed?.photo && typeof feed.photo === "object" ? feed.photo : feed;
      const rawTs = Number(photo?.timestamp || 0);
      const c = rawTs > 0 ? (rawTs < 1e12 ? rawTs * 1000 : rawTs) : 0;
      const isTop = Boolean(photo?.profileUserTopPhoto || feed?.pinned || photo?.pinned || photo?.isTop || feed?.isTop);
      if (c > 0 && !isTop && c < minTs) minTs = c;
      if (!c || c < startMs || c > endMs) continue;
      const item = mapKuaishouPhoto(feed, account.name);
      if (item) byUrl.set(item.url, item);
    }
  };

  const onResp = async (res) => {
    const u = res.url();
    if (!u.includes("/rest/v/profile/feed") && !u.includes("/graphql")) return;
    const j = await res.json().catch(() => null);
    if (!j) return;
    const pl = u.includes("/rest/v/profile/feed") ? j : j?.data?.visionProfilePhotoList;
    if (!pl || !Array.isArray(pl.feeds)) return;
    reqs += 1;
    pcursor = String(pl.pcursor ?? "");
    ingestFeeds(pl.feeds);
    if (notify) notify();
  };

  page.on("response", onResp);
  try {
    const firstP = waitResp(8_000);
    await page.goto(`https://www.kuaishou.com/profile/${account.uid}`, { waitUntil: "domcontentloaded", timeout: 60_000 });
    await firstP;
    await page.waitForTimeout(2_000);

    // 尝试提取首屏 SSR 嵌入的 __APOLLO_STATE__ 作品
    const ssrFeeds = await page
      .evaluate(() => {
        const st = window.__APOLLO_STATE__;
        if (!st || typeof st !== "object") return [];
        const out = [];
        for (const [k, v] of Object.entries(st)) {
          if (k.startsWith("VisionVideoDetailPhoto:") && v && typeof v === "object" && v.id) {
            out.push({ photo: v });
          }
        }
        return out;
      })
      .catch(() => []);
    if (Array.isArray(ssrFeeds) && ssrFeeds.length) ingestFeeds(ssrFeeds);

    if (reqs === 0 && !byUrl.size) {
      if (await isCaptchaVisible(page, "kuaishou")) {
        if (!(await waitForManualCaptcha(page, "kuaishou"))) throw blockedError("出现验证码");
      } else {
        const reason = await blockedReason(page, "kuaishou");
        if (reason) throw blockedError(reason);
      }
    }

    let rnd = 0;
    let idle = 0;
    let lastReqs = -1;
    while (idle < 20 && rnd < 250) {
      rnd += 1;
      const p = waitResp(2_800);
      await scrollKuaishouSlowly(page, idle >= 3);
      await p;
      await jitter(600, 1_100);
      if (minTs < startMs) break;
      if (reqs === lastReqs) {
        idle += 1;
        if (idle === 5 || idle === 12) {
          if (await isCaptchaVisible(page, "kuaishou")) {
            if (await waitForManualCaptcha(page, "kuaishou")) {
              idle = 0;
              continue;
            }
            throw blockedError("出现验证码");
          }
          const reason = await blockedReason(page, "kuaishou");
          if (reason) throw blockedError(reason);
        }
      } else {
        idle = 0;
        lastReqs = reqs;
      }
      if (pcursor === "no_more" && idle >= 3) break;
      if (rnd % 15 === 0) {
        const earliest = Number.isFinite(minTs) ? new Date(minTs).toISOString().slice(0, 10) : "-";
        log(`[kuaishou-backfill] ${account.name} 第 ${rnd} 轮，请求 ${reqs} 次，窗内 ${byUrl.size} 条，最早非置顶 ${earliest}`);
      }
    }
  } finally {
    page.off("response", onResp);
  }
  return [...byUrl.values()];
}

/** 抓取快手全局视频搜索（拦截 /rest/v/search/feed 与 /graphql）：搜「媒体名 + 涉藏词」，保留时间窗内全部视频并按 URL 去重 */
async function scrapeKuaishouSearch(page, account, keywords, startMs, endMs) {
  const byUrl = new Map();
  let pcursor = "";
  let reqs = 0;
  let notify = null;
  const waitResp = (ms) =>
    new Promise((resolve) => {
      const t = setTimeout(() => {
        notify = null;
        resolve(false);
      }, ms);
      notify = () => {
        clearTimeout(t);
        notify = null;
        resolve(true);
      };
    });

  const ingestFeeds = (feeds) => {
    for (const feed of feeds) {
      const photo = feed?.photo && typeof feed.photo === "object" ? feed.photo : feed;
      const rawTs = Number(photo?.timestamp || 0);
      const c = rawTs > 0 ? (rawTs < 1e12 ? rawTs * 1000 : rawTs) : 0;
      if (!c || c < startMs || c > endMs) continue;
      const item = mapKuaishouPhoto(feed, null);
      if (item) byUrl.set(item.url, item);
    }
  };

  const onResp = async (res) => {
    const u = res.url();
    if (!u.includes("/rest/v/search/feed") && !u.includes("/graphql")) return;
    const j = await res.json().catch(() => null);
    if (!j) return;
    const sp = u.includes("/rest/v/search/feed") ? j : j?.data?.visionSearchPhoto;
    if (!sp || !Array.isArray(sp.feeds)) return;
    reqs += 1;
    pcursor = String(sp.pcursor ?? "");
    ingestFeeds(sp.feeds);
    if (notify) notify();
  };

  page.on("response", onResp);
  try {
    for (let ki = 0; ki < keywords.length; ki += 1) {
      const kw = keywords[ki];
      const query = `${account.name} ${kw}`;
      pcursor = "";
      const beforeReqs = reqs;
      const firstP = waitResp(8_000);
      await page.goto(`https://www.kuaishou.com/search/video?searchKey=${encodeURIComponent(query)}`, { waitUntil: "domcontentloaded", timeout: 60_000 });
      await firstP;
      await page.waitForTimeout(1_500);

      if (reqs === beforeReqs) {
        if (await isCaptchaVisible(page, "kuaishou")) {
          if (!(await waitForManualCaptcha(page, "kuaishou"))) throw blockedError("出现验证码");
          await page.reload({ waitUntil: "domcontentloaded", timeout: 60_000 }).catch(() => undefined);
          await page.waitForTimeout(2_500);
        } else if (await isKuaishouServerError(page)) {
          log(`[kuaishou-backfill] 搜「${query}」疑似触发黑屏/服务器异常，冷却 30 秒后重试…`);
          await jitter(28_000, 35_000);
          const retryP = waitResp(8_000);
          await page.reload({ waitUntil: "domcontentloaded", timeout: 60_000 }).catch(() => undefined);
          await retryP;
          await page.waitForTimeout(2_000);
        }
      }

      let rnd = 0;
      let idle = 0;
      while (rnd < 6 && idle < 3 && pcursor !== "no_more") {
        rnd += 1;
        const prev = reqs;
        const p = waitResp(3_000);
        await scrollKuaishouSlowly(page, idle >= 1);
        await p;
        await jitter(1_000, 1_800);
        if (reqs === prev) {
          idle += 1;
          if (await isCaptchaVisible(page, "kuaishou")) {
            if (await waitForManualCaptcha(page, "kuaishou")) {
              idle = 0;
              continue;
            }
            throw blockedError("出现验证码");
          }
        } else {
          idle = 0;
        }
      }
      log(`[kuaishou-backfill] ${account.name} [${ki + 1}/${keywords.length}] 搜「${query}」→ 累计窗内 ${byUrl.size} 条`);
      await jitter(4_000, 7_000);
    }
  } finally {
    page.off("response", onResp);
  }
  return [...byUrl.values()];
}

/** 执行后台「补采历史」中排队的抖音 / 快手官方账号任务（支持断点续跑，可用 --only 账号名、--platform 过滤） */
export async function runBackfills(onlyNames = [], onlyPlatform = "") {
  if (!isConfigured()) throw new Error("请设置环境变量 SERVER_URL 和 API_KEY（可以写在项目根目录的 .env.collector 里）");
  let jobs;
  try {
    const r = await call("/open/v1/collector/backfills");
    jobs = Array.isArray(r?.data) ? r.data : [];
  } catch (err) {
    // 兼容尚未升级的旧版服务端
    if (/404|接口不存在/.test(String(err?.message || err))) return;
    throw err;
  }
  if (onlyPlatform) jobs = jobs.filter((j) => (j.platform || "douyin") === onlyPlatform);
  if (!jobs.length) {
    log("没有待执行的官方账号补采任务");
    return;
  }
  log(`发现 ${jobs.length} 个官方账号补采任务${onlyNames.length ? `（仅执行：${onlyNames.join("、")}）` : ""}`);

  for (const job of jobs) {
    const platform = job.platform === "kuaishou" ? "kuaishou" : "douyin";
    const platformName = platform === "kuaishou" ? "快手" : "抖音";
    let accounts = Array.isArray(job.accounts) ? job.accounts : [];
    if (onlyNames.length) {
      accounts = accounts.filter((a) => onlyNames.includes(a.name) || onlyNames.includes(a.mediaName));
    }
    if (!accounts.length) {
      if (!onlyNames.length) {
        await call(`/open/v1/collector/backfills/${job.id}/progress`, {
          method: "POST",
          body: JSON.stringify({ items: [], failed: true, error: `没有配置${platformName}账号 ID` }),
        });
      } else {
        log(`[${platform}-backfill #${job.id}] 未找到匹配的账号：${onlyNames.join("、")}`);
      }
      continue;
    }

    const ctx = await openContext(platform, cfg.headless);
    const page = ctx.pages()[0] || (await ctx.newPage());
    // 只屏蔽视频流（mp4/m4s）省流量；不屏蔽图片，确保弹窗验证码图片能正常显示供人工通过
    await page.route(/\.(mp4|m4s)(\?.*)?$/i, (r) => r.abort());
    try {
      const keywords = Array.isArray(job.keywords) && job.keywords.length ? job.keywords : ["西藏", "拉萨", "林芝", "日喀则", "昌都", "山南", "那曲", "阿里", "布达拉宫", "珠峰", "纳木错", "羊卓雍措"];
      const startMs = Date.parse(`${job.startDay}T00:00:00+08:00`);
      const endMs = Date.parse(`${job.endDay}T23:59:59.999+08:00`);
      const startIdx = onlyNames.length ? 0 : Math.min(Math.max(Number(job.done) || 0, 0), accounts.length);
      log(`[${platform}-backfill #${job.id}] ${job.sourceName}（${job.startDay} 至 ${job.endDay}），从第 ${startIdx + 1}/${accounts.length} 个账号开始`);
      for (let i = startIdx; i < accounts.length; i += 1) {
        const acc = accounts[i];
        const useSearch = acc.mode === "search" && keywords.length > 0;
        const modeText =
          platform === "kuaishou"
            ? useSearch
              ? `快手全局搜索 · ${keywords.length} 词（保留全部媒体并动态收录新媒体）`
              : "快手主页时间窗遍历"
            : useSearch
              ? `搜索 Ta 的作品 · ${keywords.length} 词`
              : "主页时间窗遍历";
        log(`[${platform}-backfill #${job.id}] 开始 ${acc.name}（${modeText}）`);
        try {
          const items =
            platform === "kuaishou"
              ? useSearch
                ? await scrapeKuaishouSearch(page, acc, keywords, startMs, endMs)
                : await scrapeKuaishouProfile(page, acc, startMs, endMs)
              : useSearch
                ? await scrapeDouyinProfileSearch(page, acc, keywords, startMs, endMs)
                : await scrapeDouyinProfileTraverse(page, acc, startMs, endMs);
          if (platform === "douyin") siteStatus.douyin = { ok: true, error: null, at: new Date().toISOString() };
          const r = await pushBackfillAccount(job.id, acc.name, items, i === accounts.length - 1);
          const d = r?.data;
          log(`[${platform}-backfill #${job.id}] ${acc.name}（${i + 1}/${accounts.length}）窗内 ${items.length} 条，新入库 ${d?.inserted ?? 0}，收进项目 ${d?.matched ?? 0}`);
          if (d?.status === "cancelled" || d?.status === "done") break;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          log(`[${platform}-backfill #${job.id}] ${acc.name} 失败：${msg}`);
          if (err?.blocked) {
            if (platform === "douyin") {
              siteStatus.douyin = { ok: false, error: msg, at: new Date().toISOString() };
              void heartbeat();
            }
            await call(`/open/v1/collector/backfills/${job.id}/progress`, {
              method: "POST",
              body: JSON.stringify({ items: [], accountName: acc.name, advance: false, failed: true, error: `${platformName}${msg}（在账号「${acc.name}」中断，请重新登录或过验证后点断点续跑）` }),
            }).catch(() => undefined);
            break;
          }
          // 非风控类单账号异常：推进进度并继续下一个账号
          await pushBackfillAccount(job.id, acc.name, [], i === accounts.length - 1).catch(() => undefined);
        }
        await jitter(platform === "kuaishou" ? 8_000 : 4_000, platform === "kuaishou" ? 14_000 : 8_000);
      }
    } finally {
      await ctx.close().catch(() => undefined);
    }
  }
}

async function serve() {
  if (!isConfigured()) throw new Error("请设置环境变量 SERVER_URL 和 API_KEY（可以写在项目根目录的 .env.collector 里）");
  const mine = enabledSites();
  log(`常驻运行，每 ${cfg.intervalHours} 小时一轮，每 ${HEARTBEAT_MINUTES} 分钟发一次心跳。${mine.length < 4 ? `本机负责：${mine.map(siteName).join("、")}。` : ""}按 Ctrl+C 退出。`);
  startService({ firstDelayMs: 0 });
}

const [cmd, arg, ...restArgs] = process.argv.slice(2);
const parseFlag = (args, name) => {
  const idx = args.indexOf(name);
  if (idx >= 0 && args[idx + 1]) return args[idx + 1];
  return args.find((a) => a.startsWith(`${name}=`))?.slice(name.length + 1) ?? "";
};
const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const allArgs = [arg, ...restArgs].filter(Boolean);
  const onlyNames = parseFlag(allArgs, "--only")
    .split(/[,，]/)
    .map((s) => s.trim())
    .filter(Boolean);
  const onlyPlatform = parseFlag(allArgs, "--platform").trim().toLowerCase();
  const job = cmd === "login" ? login(arg) : cmd === "run" ? runOnce() : cmd === "backfill" ? runBackfills(onlyNames, onlyPlatform) : cmd === "serve" ? serve() : null;
  if (!job) {
    console.log(`用法：node scripts/local-collector.mjs login ${[...Object.keys(SITES), ...Object.keys(LOGIN_EXTRA)].join("|")} | run | backfill [--only 账号名] [--platform douyin|kuaishou] | serve`);
    process.exit(1);
  }
  job.catch((err) => {
    console.error(err.message || err);
    process.exit(1);
  });
}

export const __test = {
  mapAweme,
  awemesFromJson,
  mapNote,
  firstSentence,
  taskOptions,
  withinWindow,
  douyinSearchUrl,
  douyinComments,
  xhsComments,
  topComments,
  parseTime,
  stripTags,
  parseLooseJson,
  lowOnlyFilter,
  taskUnits,
  heimaoSearchUrl,
  heimaoUrl,
  complaintsFromJson,
  complaintFromCard,
  ctripReviewUrl,
  reviewsFromJson,
  reviewFromCard,
  poiNameOf,
  copyProfile,
  siteProfileDir,
  launchTarget,
  launchErrorText,
  expandPath,
  networkErrorText,
  setDelayScale(v) {
    delayScale = v;
  },
  /** 换成模拟的浏览器和平台；传 null 还原 */
  setFakeBrowser(hooks) {
    testHooks.openContext = hooks?.openContext ?? null;
    testHooks.search = hooks?.search ?? null;
    testHooks.pages = hooks?.pages ?? null;
  },
  // 浏览器里的流程（测试时用本地模拟页面跑）
  searchHeimao,
  collectCtrip,
};
