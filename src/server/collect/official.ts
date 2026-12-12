/**
 * 官方媒体的两类信息源：数字报（按日期逐版读取）和微博账号（按账号读取发文），
 * 以及按时间段「补采历史」的任务（例如补齐 1 月 1 日以来的稿件，给专报用）。
 *
 * 补采任务一次只跑一个，逐天（数字报）或逐月（微博账号）推进，进度存在 backfills 表里：
 * 进程重启后接着跑，可以在后台取消。每一天 / 每个时间段采到的内容和定时采集一样入库、匹配项目、标注、送 AI 研判。
 */
import { all, get, getSetting, nowIso, run, setSetting } from "../db.ts";
import { getCookieHeader } from "../settings.ts";
import { beijingDay } from "./projects.ts";
import { getSource, recordSourceResult, type SourceRow } from "./sources.ts";
import { fetchPaperDay, type PaperConfig } from "./paper.ts";
import { fetchWeiboUser, type WeiboAccountRef, type WeiboUserConfig } from "./search/weibo-user.ts";
import { http as baseHttp, throttled } from "./search/index.ts";
import { finishRun, kickWorkers, processItems, startRun } from "./runner.ts";
import { autoRegisterDiscoveredMedia, getTibetSettings } from "../tibet/settings.ts";
import type { RawItem } from "./types.ts";
import type { MediaLevel, RunTask } from "../../shared/types.ts";

const DAY = 86_400_000;

function paperHttp(cfg: PaperConfig) {
  let host = "paper";
  try {
    host = new URL(cfg.baseUrl).hostname;
  } catch {
    /* 用默认 */
  }
  // 报社网站：同一网站请求间隔 1 秒
  return throttled(host, 1_000, baseHttp());
}

export function shiftDay(day: string, n: number): string {
  return beijingDay(new Date(Date.parse(`${day}T12:00:00+08:00`) + n * DAY));
}

/* ------------------------------------------------------------------ *
 * 定时采集
 * ------------------------------------------------------------------ */

const doneKey = (id: string) => `paper_done:${id}`;

/** 数字报定时采集：今天和昨天的报纸（已经完整读过的日期不再读） */
export async function fetchPaperFeed(source: SourceRow, log: (m: string) => void, now = new Date()): Promise<RawItem[]> {
  const cfg = source.config as unknown as PaperConfig;
  const done = getSetting<string[]>(doneKey(source.id), []);
  const today = beijingDay(now);
  const days = [shiftDay(today, -1), today].filter((d) => !done.includes(d));
  const out: RawItem[] = [];
  const finished: string[] = [];
  for (const day of days) {
    const r = await fetchPaperDay(paperHttp(cfg), cfg, day, log);
    out.push(...r.items);
    if (r.pages > 0) finished.push(day);
  }
  if (finished.length) setSetting(doneKey(source.id), [...done, ...finished].slice(-14));
  return out;
}

/** 这个源要读的微博账号：自己填的 + 官方媒体库里填了 uid 的 */
export function weiboAccountsOf(cfg: WeiboUserConfig): WeiboAccountRef[] {
  const map = new Map<string, WeiboAccountRef>();
  for (const a of cfg.accounts ?? []) map.set(a.uid, a);
  if (cfg.fromMedia !== false) {
    for (const m of getTibetSettings().media) {
      if (!m.enabled) continue;
      for (const a of m.accounts) if (a.platform === "weibo" && a.uid) map.set(a.uid, { uid: a.uid, name: a.name || m.name });
    }
  }
  return [...map.values()];
}

export type DouyinAccountMode = "search" | "traverse";
export type DouyinAccountRef = { uid: string; name: string; mediaName: string; level: MediaLevel; mode: DouyinAccountMode };
export type DouyinUserConfig = { fromMedia?: boolean; accounts?: { uid: string; name: string }[]; keywords?: string[] };

const DEFAULT_DOUYIN_SEARCH_KEYWORDS = ["西藏", "拉萨", "林芝", "日喀则", "昌都", "山南", "那曲", "阿里", "布达拉宫", "珠峰", "纳木错", "羊卓雍措"];
const TIBET_NAME_RE = /西藏|拉萨|日喀则|昌都|林芝|山南|那曲|阿里|珠峰|布达拉/;

function douyinModeOf(name: string, mediaName: string, level: MediaLevel): DouyinAccountMode {
  if (level === "regional" || level === "gov" || TIBET_NAME_RE.test(name) || TIBET_NAME_RE.test(mediaName)) return "traverse";
  return "search";
}

/** 这个源要读的抖音账号：自己填的 + 官方媒体库里填了 sec_uid 的 */
export function douyinAccountsOf(cfg: DouyinUserConfig): DouyinAccountRef[] {
  const map = new Map<string, DouyinAccountRef>();
  for (const a of cfg.accounts ?? []) {
    const name = a.name || a.uid;
    map.set(a.uid, { uid: a.uid, name, mediaName: name, level: "other", mode: douyinModeOf(name, name, "other") });
  }
  if (cfg.fromMedia !== false) {
    for (const m of getTibetSettings().media) {
      if (!m.enabled || m.level === "other") continue;
      for (const a of m.accounts) {
        if (a.platform === "douyin" && a.uid) {
          const name = a.name || m.name;
          map.set(a.uid, { uid: a.uid, name, mediaName: m.name, level: m.level, mode: douyinModeOf(name, m.name, m.level) });
        }
      }
    }
  }
  return [...map.values()];
}

/** 这个源要读的快手账号：自己填的 + 官方媒体库里填了 eid 的 */
export function kuaishouAccountsOf(cfg: DouyinUserConfig): DouyinAccountRef[] {
  const map = new Map<string, DouyinAccountRef>();
  for (const a of cfg.accounts ?? []) {
    const name = a.name || a.uid;
    map.set(a.uid, { uid: a.uid, name, mediaName: name, level: "other", mode: douyinModeOf(name, name, "other") });
  }
  if (cfg.fromMedia !== false) {
    for (const m of getTibetSettings().media) {
      if (!m.enabled || m.level === "other") continue;
      for (const a of m.accounts) {
        if (a.platform === "kuaishou" && a.uid) {
          const name = a.name || m.name;
          map.set(a.uid, { uid: a.uid, name, mediaName: m.name, level: m.level, mode: douyinModeOf(name, m.name, m.level) });
        }
      }
    }
  }
  return [...map.values()];
}

const isCollectorBackfillType = (type: string) => type === "douyin_user" || type === "kuaishou_user";

/** 微博账号定时采集：最近 N 天含关键词的发文（没填关键词就读最新发文） */
export async function fetchWeiboUserFeed(source: SourceRow, log: (m: string) => void, now = new Date()): Promise<RawItem[]> {
  const cfg = source.config as unknown as WeiboUserConfig;
  const accounts = weiboAccountsOf(cfg);
  if (!accounts.length) throw new Error("还没有微博账号：在「西藏专项设置 → 官方媒体」给媒体填上微博 uid，或在信息源里直接填账号");
  const cookie = getCookieHeader("weibo");
  const http = throttled("weibo.com", 6_000, baseHttp());
  const start = new Date(now.getTime() - (cfg.days ?? 3) * DAY);
  const qs = cfg.keywords?.length ? cfg.keywords : [null];
  const out: RawItem[] = [];
  for (const a of accounts) for (const q of qs) out.push(...(await fetchWeiboUser(http, cookie, a, { start, end: now, q }, log)));
  return out;
}

/* ------------------------------------------------------------------ *
 * 补采历史
 * ------------------------------------------------------------------ */

export type BackfillView = {
  id: number;
  sourceId: string;
  sourceName: string | null;
  startDay: string;
  endDay: string;
  status: "queued" | "running" | "done" | "failed" | "cancelled";
  cursor: string | null;
  done: number;
  total: number;
  fetched: number;
  inserted: number;
  matched: number;
  error: string | null;
  createdAt: string;
  updatedAt: string;
  finishedAt: string | null;
};

type BackfillRow = {
  id: number;
  source_id: string;
  source_name: string | null;
  start_day: string;
  end_day: string;
  status: string;
  cursor: string | null;
  done: number;
  total: number;
  fetched: number;
  inserted: number;
  matched: number;
  error: string | null;
  created_at: string;
  updated_at: string;
  finished_at: string | null;
};

function toView(r: BackfillRow): BackfillView {
  return {
    id: r.id,
    sourceId: r.source_id,
    sourceName: r.source_name,
    startDay: r.start_day,
    endDay: r.end_day,
    status: (["queued", "running", "done", "failed", "cancelled"].includes(r.status) ? r.status : "failed") as BackfillView["status"],
    cursor: r.cursor,
    done: r.done,
    total: r.total,
    fetched: r.fetched,
    inserted: r.inserted,
    matched: r.matched,
    error: r.error,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    finishedAt: r.finished_at,
  };
}

const SELECT = "SELECT b.*, s.name AS source_name FROM backfills b LEFT JOIN sources s ON s.id = b.source_id";

export function listBackfills(limit = 50): BackfillView[] {
  return all<BackfillRow>(`${SELECT} ORDER BY b.id DESC LIMIT ?`, limit).map(toView);
}

export function getBackfill(id: number): BackfillView | null {
  const r = get<BackfillRow>(`${SELECT} WHERE b.id = ?`, id);
  return r ? toView(r) : null;
}

const isDayStr = (v: unknown): v is string => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00+08:00`));

/** 月份切片：[startDay, endDay] 按自然月切开（微博账号补采） */
export function monthWindows(startDay: string, endDay: string): { start: string; end: string }[] {
  const out: { start: string; end: string }[] = [];
  let cur = startDay;
  while (cur <= endDay) {
    const [y, m] = cur.split("-").map(Number) as [number, number];
    const nextMonth = `${m === 12 ? y + 1 : y}-${String(m === 12 ? 1 : m + 1).padStart(2, "0")}-01`;
    const last = shiftDay(nextMonth, -1);
    out.push({ start: cur, end: last < endDay ? last : endDay });
    cur = nextMonth;
  }
  return out;
}

function unitsOf(source: SourceRow, startDay: string, endDay: string): number {
  if (source.type === "paper") return Math.round((Date.parse(`${endDay}T00:00:00Z`) - Date.parse(`${startDay}T00:00:00Z`)) / DAY) + 1;
  if (source.type === "douyin_user") return Math.max(douyinAccountsOf(source.config as unknown as DouyinUserConfig).length, 1);
  if (source.type === "kuaishou_user") return Math.max(kuaishouAccountsOf(source.config as unknown as DouyinUserConfig).length, 1);
  const cfg = source.config as unknown as WeiboUserConfig;
  return monthWindows(startDay, endDay).length * Math.max(weiboAccountsOf(cfg).length, 1) * Math.max(cfg.keywords?.length ?? 1, 1);
}

export function createBackfill(sourceId: string, startDay: unknown, endDay: unknown, now = new Date()): BackfillView {
  const source = getSource(sourceId);
  if (!source) throw new Error("信息源不存在");
  if (source.type !== "paper" && source.type !== "weibo_user" && !isCollectorBackfillType(source.type)) throw new Error("只有数字报、微博账号、抖音账号、快手账号这四类信息源能补采历史");
  if (!isDayStr(startDay) || !isDayStr(endDay)) throw new Error("日期格式应为 YYYY-MM-DD");
  if (startDay > endDay) throw new Error("开始日期不能晚于结束日期");
  const today = beijingDay(now);
  const end = endDay > today ? today : endDay;
  if (Date.parse(`${end}T00:00:00Z`) - Date.parse(`${startDay}T00:00:00Z`) > 800 * DAY) throw new Error("一次最多补采两年");
  if (source.type === "weibo_user") {
    if (!getCookieHeader("weibo")) throw new Error("未配置微博 Cookie（在「系统设置 → 平台账号」粘贴）");
    if (!weiboAccountsOf(source.config as unknown as WeiboUserConfig).length) throw new Error("这个信息源还没有可读取的微博账号（需要填 uid）");
  }
  if (source.type === "douyin_user") {
    if (!douyinAccountsOf(source.config as unknown as DouyinUserConfig).length) throw new Error("这个信息源还没有可读取的抖音账号（在「西藏专项设置 → 官方媒体」填上抖音 sec_uid）");
  }
  if (source.type === "kuaishou_user") {
    if (!kuaishouAccountsOf(source.config as unknown as DouyinUserConfig).length) throw new Error("这个信息源还没有可读取的快手账号（在「西藏专项设置 → 官方媒体」填上快手 eid）");
  }
  if (get("SELECT 1 FROM backfills WHERE source_id = ? AND status IN ('queued', 'running')", sourceId)) throw new Error("这个信息源已经有一个补采任务在排队或进行中");
  const t = nowIso();
  const r = run(
    "INSERT INTO backfills (source_id, start_day, end_day, status, total, created_at, updated_at) VALUES (?, ?, ?, 'queued', ?, ?, ?)",
    sourceId, startDay, end, unitsOf(source, startDay, end), t, t,
  );
  if (!isCollectorBackfillType(source.type)) kickBackfills();
  return getBackfill(r.lastInsertRowid)!;
}

export function cancelBackfill(id: number): boolean {
  return run("UPDATE backfills SET status = 'cancelled', updated_at = ?, finished_at = ? WHERE id = ? AND status IN ('queued', 'running')", nowIso(), nowIso(), id).changes > 0;
}

/** 断点续跑：把失败或已取消的补采任务重新放进队列，从上次记录的 done / cursor 接着跑 */
export function resumeBackfill(id: number): BackfillView {
  const job = getBackfill(id);
  if (!job) throw new Error("补采任务不存在");
  if (job.status === "running" || job.status === "queued") throw new Error("该任务已经在运行或排队中");
  if (job.status === "done") throw new Error("该任务已经完成");
  const source = getSource(job.sourceId);
  if (!source) throw new Error("信息源已删除");
  if (source.type === "weibo_user") {
    if (!getCookieHeader("weibo")) throw new Error("未配置微博 Cookie（在「系统设置 → 平台账号」粘贴）");
    if (!weiboAccountsOf(source.config as unknown as WeiboUserConfig).length) throw new Error("这个信息源还没有可读取的微博账号（需要填 uid）");
  }
  if (source.type === "douyin_user") {
    if (!douyinAccountsOf(source.config as unknown as DouyinUserConfig).length) throw new Error("这个信息源还没有可读取的抖音账号（需要填 sec_uid）");
  }
  if (source.type === "kuaishou_user") {
    if (!kuaishouAccountsOf(source.config as unknown as DouyinUserConfig).length) throw new Error("这个信息源还没有可读取的快手账号（需要填 eid）");
  }
  if (get("SELECT 1 FROM backfills WHERE source_id = ? AND status IN ('queued', 'running') AND id != ?", job.sourceId, id)) {
    throw new Error("这个信息源已经有一个补采任务在排队或进行中");
  }
  const total = Math.max(job.done, unitsOf(source, job.startDay, job.endDay));
  run("UPDATE backfills SET status = 'queued', error = NULL, finished_at = NULL, total = ?, updated_at = ? WHERE id = ?", total, nowIso(), id);
  if (!isCollectorBackfillType(source.type)) kickBackfills();
  return getBackfill(id)!;
}

export type CollectorBackfillTask = {
  id: number;
  sourceId: string;
  sourceName: string;
  platform: "douyin" | "kuaishou";
  startDay: string;
  endDay: string;
  status: BackfillView["status"];
  done: number;
  total: number;
  cursor: string | null;
  keywords: string[];
  accounts: DouyinAccountRef[];
};

/** 本机采集器拉取待执行的抖音 / 快手官方账号历史补采任务 */
export function listCollectorBackfills(): CollectorBackfillTask[] {
  const rows = all<BackfillRow>(
    `${SELECT} WHERE b.status IN ('queued', 'running') AND s.type IN ('douyin_user', 'kuaishou_user') ORDER BY b.id`,
  );
  const out: CollectorBackfillTask[] = [];
  for (const r of rows) {
    const source = getSource(r.source_id);
    if (!source || !isCollectorBackfillType(source.type)) continue;
    const cfg = source.config as unknown as DouyinUserConfig;
    const platform = source.type === "kuaishou_user" ? "kuaishou" : "douyin";
    const accounts = platform === "kuaishou" ? kuaishouAccountsOf(cfg) : douyinAccountsOf(cfg);
    const keywords = cfg.keywords?.length ? cfg.keywords : DEFAULT_DOUYIN_SEARCH_KEYWORDS;
    out.push({
      id: r.id,
      sourceId: r.source_id,
      sourceName: r.source_name ?? source.name,
      platform,
      startDay: r.start_day,
      endDay: r.end_day,
      status: toView(r).status,
      done: r.done,
      total: Math.max(r.total, accounts.length),
      cursor: r.cursor,
      keywords,
      accounts,
    });
  }
  return out;
}

/** 本机采集器逐账号回传抖音主页补采数据与进度 */
export function reportCollectorBackfill(
  id: number,
  input: {
    items?: RawItem[];
    cursor?: string | null;
    accountName?: string | null;
    advance?: boolean;
    finished?: boolean;
    failed?: boolean;
    error?: string | null;
  },
): { ok: boolean; status: string; fetched: number; inserted: number; matched: number; done: number; total: number } {
  const job = getBackfill(id);
  if (!job) throw new Error("补采任务不存在");
  if (job.status === "cancelled" || job.status === "done") {
    return { ok: false, status: job.status, fetched: 0, inserted: 0, matched: 0, done: job.done, total: job.total };
  }
  const source = getSource(job.sourceId);
  if (!source || !isCollectorBackfillType(source.type)) throw new Error("信息源不存在或不是本机采集器补采源");

  if (job.status === "queued") {
    run("UPDATE backfills SET status = 'running', updated_at = ? WHERE id = ?", nowIso(), id);
  }

  let fetched = 0;
  let inserted = 0;
  let matched = 0;
  if (input.items?.length) {
    // 动态发现新媒体源：把快手/抖音搜索结果里遇到的正规媒体自动补录进官方媒体库，再走入库标注
    const platform = source.type === "kuaishou_user" ? "kuaishou" : "douyin";
    const discovered = autoRegisterDiscoveredMedia(
      input.items
        .filter((it) => it.author)
        .map((it) => {
          const raw = (it.raw && typeof it.raw === "object" ? it.raw : {}) as Record<string, unknown>;
          return {
            platform,
            name: String(it.author),
            uid: typeof raw.authorEid === "string" ? raw.authorEid : typeof raw.authorUid === "string" ? raw.authorUid : null,
            verified: Boolean(raw.authorVerified),
          };
        }),
    );
    if (discovered.added.length || discovered.enriched.length) {
      console.log(
        `[media-discover] 动态更新官方媒体库：新增 ${discovered.added.length} 个${discovered.added.length ? `（${discovered.added.slice(0, 8).join("、")}）` : ""}，补充账号 ${discovered.enriched.length} 个`,
      );
    }
    const r = processItems(input.items, source, { via: "feed", query: input.accountName ?? null, originProjectId: null, runId: null });
    fetched = input.items.length;
    inserted = r.inserted;
    matched = r.matched;
    kickWorkers();
  }

  const cursor = input.cursor ?? input.accountName ?? job.cursor ?? "";
  if (input.advance !== false && !input.failed) {
    progress(id, { fetched, inserted, matched }, cursor);
  } else if (fetched > 0) {
    run(
      "UPDATE backfills SET fetched = fetched + ?, inserted = inserted + ?, matched = matched + ?, updated_at = ? WHERE id = ?",
      fetched, inserted, matched, nowIso(), id,
    );
  }

  const latest = getBackfill(id)!;
  if (input.failed) {
    const msg = (input.error || "本机采集器采集失败").slice(0, 300);
    run("UPDATE backfills SET status = 'failed', error = ?, finished_at = ?, updated_at = ? WHERE id = ?", msg, nowIso(), nowIso(), id);
    return { ok: true, status: "failed", fetched, inserted, matched, done: latest.done, total: latest.total };
  }
  if (input.finished || latest.done >= latest.total) {
    run("UPDATE backfills SET status = 'done', error = ?, finished_at = ?, updated_at = ? WHERE id = ? AND status = 'running'", input.error ?? null, nowIso(), nowIso(), id);
    recordSourceResult(source.id, "ok", null, latest.fetched);
    return { ok: true, status: "done", fetched, inserted, matched, done: latest.done, total: latest.total };
  }
  return { ok: true, status: "running", fetched, inserted, matched, done: latest.done, total: latest.total };
}

/** 删除补采记录（不影响已采集入库的数据；运行中/排队中的需先取消） */
export function deleteBackfill(id: number): boolean {
  const job = getBackfill(id);
  if (!job) return false;
  if (job.status === "running" || job.status === "queued") throw new Error("请先取消再删除");
  return run("DELETE FROM backfills WHERE id = ?", id).changes > 0;
}

function statusOf(id: number): string | undefined {
  return get<{ status: string }>("SELECT status FROM backfills WHERE id = ?", id)?.status;
}

function progress(id: number, add: { fetched: number; inserted: number; matched: number }, cursor: string): void {
  run(
    "UPDATE backfills SET done = done + 1, fetched = fetched + ?, inserted = inserted + ?, matched = matched + ?, cursor = ?, updated_at = ? WHERE id = ?",
    add.fetched, add.inserted, add.matched, cursor, nowIso(), id,
  );
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** 测试用：替换真实的采集 */
type Fetchers = { paperDay: typeof fetchPaperDay; weiboUser: typeof fetchWeiboUser };
let fetchers: Fetchers = { paperDay: fetchPaperDay, weiboUser: fetchWeiboUser };
export function setBackfillFetchersForTest(f: Partial<Fetchers> | null): void {
  fetchers = { paperDay: f?.paperDay ?? fetchPaperDay, weiboUser: f?.weiboUser ?? fetchWeiboUser };
}

async function runJob(job: BackfillView): Promise<void> {
  const source = getSource(job.sourceId);
  if (!source) {
    run("UPDATE backfills SET status = 'failed', error = '信息源已删除', finished_at = ?, updated_at = ? WHERE id = ?", nowIso(), nowIso(), job.id);
    return;
  }
  run("UPDATE backfills SET status = 'running', updated_at = ? WHERE id = ?", nowIso(), job.id);
  const runId = startRun("feed", { sourceId: source.id, trigger: "backfill" });
  const log = (m: string) => console.log(`[backfill ${job.id}] ${m}`);
  const tasks: RunTask[] = [];
  let fails = 0;
  let lastError: string | null = null;
  const totals = { fetched: 0, inserted: 0, matched: 0 };
  const handle = (items: RawItem[], unit: string, t0: number) => {
    const r = processItems(items, source, { via: "feed", query: null, originProjectId: null, runId });
    totals.fetched += items.length;
    totals.inserted += r.inserted;
    totals.matched += r.matched;
    if (tasks.length < 400) tasks.push({ sourceId: source.id, sourceName: source.name, query: unit, status: "ok", fetched: items.length, inserted: r.inserted, matched: r.matched, blocked: r.blocked, error: null, ms: Date.now() - t0 });
    progress(job.id, { fetched: items.length, inserted: r.inserted, matched: r.matched }, unit);
    kickWorkers();
  };
  const failUnit = (unit: string, err: unknown, t0: number) => {
    lastError = err instanceof Error ? err.message : String(err);
    fails += 1;
    if (tasks.length < 400) tasks.push({ sourceId: source.id, sourceName: source.name, query: unit, status: "failed", fetched: 0, inserted: 0, matched: 0, error: lastError.slice(0, 200), ms: Date.now() - t0 });
    log(`${unit} 失败：${lastError}`);
  };
  try {
    if (source.type === "paper") {
      const cfg = source.config as unknown as PaperConfig;
      let day = job.cursor ? shiftDay(job.cursor, 1) : job.startDay;
      for (; day <= job.endDay; day = shiftDay(day, 1)) {
        if (statusOf(job.id) !== "running") return;
        const t0 = Date.now();
        try {
          const r = await fetchers.paperDay(paperHttp(cfg), cfg, day, log);
          handle(r.items, day, t0);
          fails = 0;
        } catch (err) {
          failUnit(day, err, t0);
          if (fails >= 5) throw new Error(`连续 5 天读取失败，已停止：${lastError}`);
          await sleep(5_000);
          progress(job.id, { fetched: 0, inserted: 0, matched: 0 }, day);
        }
      }
    } else {
      const cfg = source.config as unknown as WeiboUserConfig;
      const cookie = getCookieHeader("weibo");
      const http = throttled("weibo.com", 6_000, baseHttp());
      const units: { key: string; account: WeiboAccountRef; q: string | null; start: string; end: string }[] = [];
      for (const w of monthWindows(job.startDay, job.endDay)) {
        for (const a of weiboAccountsOf(cfg)) for (const q of cfg.keywords?.length ? cfg.keywords : [null]) units.push({ key: `${w.start}~${w.end} ${a.name}${q ? ` ${q}` : ""}`, account: a, q, ...w });
      }
      const startIdx = job.done;
      for (let i = startIdx; i < units.length; i += 1) {
        if (statusOf(job.id) !== "running") return;
        const u = units[i]!;
        const t0 = Date.now();
        try {
          const items = await fetchers.weiboUser(http, cookie, u.account, { start: new Date(`${u.start}T00:00:00+08:00`), end: new Date(Date.parse(`${u.end}T00:00:00+08:00`) + DAY), q: u.q }, log);
          handle(items, u.key, t0);
          fails = 0;
        } catch (err) {
          failUnit(u.key, err, t0);
          if (/Cookie/.test(lastError ?? "") || fails >= 5) throw new Error(lastError ?? "读取失败");
          progress(job.id, { fetched: 0, inserted: 0, matched: 0 }, u.key);
        }
      }
    }
    run("UPDATE backfills SET status = 'done', error = ?, finished_at = ?, updated_at = ? WHERE id = ? AND status = 'running'", lastError, nowIso(), nowIso(), job.id);
    recordSourceResult(source.id, "ok", null, totals.fetched);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    run("UPDATE backfills SET status = 'failed', error = ?, finished_at = ?, updated_at = ? WHERE id = ?", msg.slice(0, 300), nowIso(), nowIso(), job.id);
    lastError = msg;
  } finally {
    const failed = tasks.filter((t) => t.status === "failed").length;
    finishRun(runId, {
      status: !tasks.length ? (lastError ? "failed" : "ok") : failed === 0 ? "ok" : failed === tasks.length ? "failed" : "partial",
      ...totals,
      error: lastError,
      tasks,
    });
  }
}

let working = false;

/** 依次处理排队的补采任务 */
export function kickBackfills(): void {
  if (working) return;
  working = true;
  void (async () => {
    try {
      for (;;) {
        const next = get<BackfillRow>(`${SELECT} WHERE b.status IN ('queued', 'running') AND (s.type IS NULL OR s.type NOT IN ('douyin_user', 'kuaishou_user')) ORDER BY b.id LIMIT 1`);
        if (!next) break;
        await runJob(toView(next));
      }
    } catch (err) {
      console.error("[backfill] 出错:", err instanceof Error ? err.message : err);
    } finally {
      working = false;
    }
  })();
}

/** 测试用：等补采任务都跑完 */
export async function backfillsIdle(timeoutMs = 10_000): Promise<void> {
  const t0 = Date.now();
  while (working && Date.now() - t0 < timeoutMs) await sleep(20);
}
