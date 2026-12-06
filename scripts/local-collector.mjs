#!/usr/bin/env node
// 本机采集器：在一台常开的电脑上，用真实的 Chrome 登录抖音、小红书，按舆情系统下发的项目搜索词低频搜索，
// 把结果推送回舆情系统。登录状态只保存在这台电脑上，不会上传。
//
// 用法：
//   node scripts/local-collector.mjs login douyin   打开浏览器，扫码登录抖音（只需一次）
//   node scripts/local-collector.mjs login xhs      同上，小红书
//   node scripts/local-collector.mjs run            立即跑一轮
//   node scripts/local-collector.mjs serve          常驻运行，每 INTERVAL_HOURS 小时一轮；每 10 分钟发一次心跳，
//                                                  离线或平台登录失效时舆情系统会推送预警
//
// 环境变量：
//   SERVER_URL      舆情系统地址，例如 http://192.168.1.10:8788（必填）
//   API_KEY         开放接口里创建的密钥，需要「推送」权限（必填）
//   PROFILE_DIR     浏览器资料目录，默认 ~/.yuqing-collector
//   CHROME_CHANNEL  默认 chrome（用本机安装的 Chrome）；设为 bundled 则用 Playwright 自带的浏览器
//   HEADLESS        1 = 不显示浏览器窗口（更容易触发验证，默认 0）
//   INTERVAL_HOURS  serve 模式的间隔，默认 5
//   PER_QUERY       每个搜索词最多取多少条，默认 20
//   DETAIL_PER_QUERY 开启「带回热门评论」时，每个搜索词最多打开几条新内容的详情页，默认 5
//
// 排序（最新 / 综合）、只要多少天内发布的、要不要带回热门评论，在舆情系统「信息源 → 抖音 / 小红书」里设置，
// 随任务下发，不用改这个脚本。
// 采集方式：打开平台自己的搜索页，读取页面自己加载的搜索结果数据（签名由页面脚本自己计算，不做任何破解），
// 读不到时退回读取页面上的卡片。每次搜索之间随机等待 10–25 秒，遇到登录失效或验证码就停止该平台本轮的采集。
// 请遵守各平台的用户协议并保持低频；采集量大或要求稳定时，请改用正规的数据服务接口。

import { chromium } from "playwright";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

try {
  process.loadEnvFile(fileURLToPath(new URL("../.env.collector", import.meta.url)));
} catch {
  /* 没有 .env.collector 时忽略 */
}

const SERVER = (process.env.SERVER_URL || "").replace(/\/+$/, "");
const API_KEY = (process.env.API_KEY || "").trim();
const PROFILE_DIR = process.env.PROFILE_DIR || join(homedir(), ".yuqing-collector");
const CHANNEL = process.env.CHROME_CHANNEL === "bundled" ? undefined : process.env.CHROME_CHANNEL || "chrome";
const HEADLESS = process.env.HEADLESS === "1";
const INTERVAL_HOURS = Math.max(Number(process.env.INTERVAL_HOURS || 5), 1);
const PER_QUERY = Math.min(Math.max(Number(process.env.PER_QUERY || 20), 5), 50);
const DETAIL_PER_QUERY = Math.min(Math.max(Number(process.env.DETAIL_PER_QUERY || 5), 0), 20);
const HEARTBEAT_MINUTES = 10;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const jitter = (min, max) => sleep(min + Math.random() * (max - min));
const log = (...args) => console.log(new Date().toLocaleString("zh-CN", { hour12: false }), ...args);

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

/* ------------------------------------------------------------------ *
 * 与舆情系统通信
 * ------------------------------------------------------------------ */

async function call(path, init = {}) {
  const res = await fetch(SERVER + path, {
    ...init,
    headers: { authorization: `Bearer ${API_KEY}`, "content-type": "application/json", ...(init.headers || {}) },
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    /* 非 JSON */
  }
  if (!res.ok) throw new Error(`${path} 返回 ${res.status}：${data?.error?.message || text.slice(0, 120)}`);
  return data;
}

/** 各平台最近一次采集的状态，随心跳上报：登录失效、出现验证码时舆情系统会推送预警 */
const siteStatus = {};
let heartbeatSupported = true;

/** 心跳：告诉舆情系统采集器还在运行（采集中也照常发） */
async function heartbeat() {
  if (!heartbeatSupported || !SERVER || !API_KEY) return;
  try {
    await call("/open/v1/collector/heartbeat", { method: "POST", body: JSON.stringify({ intervalMinutes: HEARTBEAT_MINUTES, sites: siteStatus }) });
  } catch (err) {
    if (/ 404：/.test(err.message)) {
      heartbeatSupported = false;
      log("舆情系统版本较旧，不支持心跳，已停用心跳（不影响采集）");
    } else {
      log(`心跳发送失败：${err.message}`);
    }
  }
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

/* ------------------------------------------------------------------ *
 * 浏览器
 * ------------------------------------------------------------------ */

async function openContext(headless) {
  return chromium.launchPersistentContext(PROFILE_DIR, {
    channel: CHANNEL,
    headless,
    viewport: { width: 1360, height: 900 },
    locale: "zh-CN",
    timezoneId: "Asia/Shanghai",
    args: ["--no-first-run", "--no-default-browser-check", "--disable-blink-features=AutomationControlled"],
  });
}

/** 搜索页上出现了登录框或验证码 */
async function blockedReason(page, site) {
  const text = await page.evaluate(() => (document.body?.innerText || "").slice(0, 5000)).catch(() => "");
  if (/验证码|拖动滑块|请完成下列验证|安全验证|captcha/i.test(text)) return "出现验证码";
  if (site === "xhs" && /登录后查看搜索结果/.test(text)) return "登录已失效";
  if (site === "douyin" && /登录后即可|扫码登录|请先登录/.test(text) && !/搜索结果/.test(text)) return "登录已失效";
  return null;
}

/* ------------------------------------------------------------------ *
 * 搜索方式（舆情系统随任务下发；旧版系统没有，按默认）
 * ------------------------------------------------------------------ */

const DEFAULT_OPTIONS = { sort: "latest", within: 7, comments: 0 };

function taskOptions(task) {
  const o = task?.options || {};
  const within = [0, 1, 7, 180].includes(Number(o.within)) ? Number(o.within) : DEFAULT_OPTIONS.within;
  return { sort: o.sort === "general" ? "general" : "latest", within, comments: Math.min(Math.max(Math.round(Number(o.comments)) || 0, 0), 20) };
}

/** 平台的时间筛选不一定生效（排序选了综合时也会混进老内容），按发布时间再筛一遍；没有发布时间的保留 */
function withinWindow(items, within, now = Date.now()) {
  if (!within) return items;
  const since = now - within * 86_400_000;
  return items.filter((it) => !it.publishedAt || Date.parse(it.publishedAt) >= since);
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
    if (blocked) throw Object.assign(new Error(blocked), { blocked: true });
    for (let i = 0; i < 4 && found.size < PER_QUERY; i += 1) {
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
  return [...found.values()].slice(0, PER_QUERY);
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
    if (blocked) throw Object.assign(new Error(blocked), { blocked: true });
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
    for (let i = 0; i < 3 && found.size < PER_QUERY; i += 1) {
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
  return [...found.values()].slice(0, PER_QUERY);
}

const SEARCH = { douyin: searchDouyin, xhs: searchXhs };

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
    if (blocked) throw Object.assign(new Error(blocked), { blocked: true });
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
async function addComments(page, site, items, limit) {
  const candidates = items.filter((it) => (it.metrics?.comments ?? 1) > 0);
  if (!candidates.length || !DETAIL_PER_QUERY) return null;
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
    .slice(0, DETAIL_PER_QUERY);
  for (const it of picks) {
    await jitter(8000, 15000);
    try {
      it.comments = await fetchComments(page, site, it, limit);
      log(`  [${site}]「${it.title.slice(0, 24)}」带回 ${it.comments.length} 条热门评论`);
    } catch (err) {
      if (err.blocked) return err.message;
      log(`  [${site}]「${it.title.slice(0, 24)}」评论没读到：${err.message}`);
    }
  }
  return null;
}
const HOME = { douyin: "https://www.douyin.com/", xhs: "https://www.xiaohongshu.com/explore" };

/* ------------------------------------------------------------------ *
 * 命令
 * ------------------------------------------------------------------ */

async function login(site) {
  if (!HOME[site]) throw new Error("用法：node scripts/local-collector.mjs login douyin|xhs");
  log(`打开浏览器，请在窗口里扫码登录${site === "xhs" ? "小红书" : "抖音"}。登录完成后关闭浏览器窗口即可。`);
  const ctx = await openContext(false);
  const page = ctx.pages()[0] || (await ctx.newPage());
  await page.goto(HOME[site], { waitUntil: "domcontentloaded" });
  await new Promise((resolve) => ctx.on("close", resolve));
  log("浏览器已关闭，登录状态已保存在", PROFILE_DIR);
}

async function runOnce() {
  if (!SERVER || !API_KEY) throw new Error("请设置环境变量 SERVER_URL 和 API_KEY（可以写在项目根目录的 .env.collector 里）");
  const { data: tasks } = await call("/open/v1/collector/tasks");
  const supported = tasks.filter((t) => SEARCH[t.site]);
  if (!supported.length) {
    log("没有需要采集的任务（项目里关掉了抖音、小红书，或者还没有项目）");
    return;
  }
  log(`本轮任务：${supported.length} 个（${[...new Set(supported.map((t) => t.projectName))].join("、")}）`);
  const ctx = await openContext(HEADLESS);
  const page = ctx.pages()[0] || (await ctx.newPage());
  const stopped = new Set();
  const summary = { searches: 0, items: 0, inserted: 0, matched: 0, failed: 0 };
  try {
    for (const task of supported) {
      for (const query of task.queries) {
        if (stopped.has(task.site)) break;
        try {
          const opts = taskOptions(task);
          const items = withinWindow(await SEARCH[task.site](page, query, opts), opts.within);
          const blockedAt = opts.comments > 0 ? await addComments(page, task.site, items, opts.comments) : null;
          siteStatus[task.site] = { ok: true, error: null, at: new Date().toISOString() };
          const r = await push(task, query, items);
          summary.searches += 1;
          summary.items += items.length;
          summary.inserted += r?.inserted ?? 0;
          summary.matched += r?.matched ?? 0;
          log(`[${task.site}] ${task.projectName}「${query}」抓到 ${items.length} 条，新增 ${r?.inserted ?? 0}，命中 ${r?.matched ?? 0}`);
          // 打开详情页时遇到验证或登录失效：搜到的已经回传了，再按拦截处理（本轮停止这个平台）
          if (blockedAt) throw Object.assign(new Error(blockedAt), { blocked: true });
        } catch (err) {
          summary.failed += 1;
          log(`[${task.site}] ${task.projectName}「${query}」失败：${err.message}`);
          if (err.blocked) {
            stopped.add(task.site);
            siteStatus[task.site] = { ok: false, error: err.message, at: new Date().toISOString() };
            void heartbeat();
            log(`[${task.site}] ${err.message}，本轮停止采集该平台。请运行 login ${task.site} 重新登录或手动完成验证。`);
          }
        }
        await jitter(10_000, 25_000);
      }
    }
  } finally {
    await ctx.close().catch(() => undefined);
  }
  log(`本轮结束：搜索 ${summary.searches} 次，抓到 ${summary.items} 条，新增 ${summary.inserted}，命中项目 ${summary.matched}，失败 ${summary.failed}`);
  await heartbeat();
}

async function serve() {
  log(`常驻运行，每 ${INTERVAL_HOURS} 小时一轮，每 ${HEARTBEAT_MINUTES} 分钟发一次心跳。按 Ctrl+C 退出。`);
  await heartbeat();
  setInterval(() => void heartbeat(), HEARTBEAT_MINUTES * 60_000);
  for (;;) {
    try {
      await runOnce();
    } catch (err) {
      log("本轮出错：", err.message);
    }
    const waitMs = INTERVAL_HOURS * 3_600_000 * (0.9 + Math.random() * 0.2);
    log(`下一轮在 ${new Date(Date.now() + waitMs).toLocaleString("zh-CN", { hour12: false })}`);
    await sleep(waitMs);
  }
}

const [cmd, arg] = process.argv.slice(2);
const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const job = cmd === "login" ? login(arg) : cmd === "run" ? runOnce() : cmd === "serve" ? serve() : null;
  if (!job) {
    console.log("用法：node scripts/local-collector.mjs login douyin|xhs | run | serve");
    process.exit(1);
  }
  job.catch((err) => {
    console.error(err.message || err);
    process.exit(1);
  });
}

export const __test = { mapAweme, awemesFromJson, mapNote, firstSentence, taskOptions, withinWindow, douyinSearchUrl, douyinComments, xhsComments, topComments };
