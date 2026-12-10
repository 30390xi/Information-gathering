/**
 * 采集编排：
 *   runProject  项目到期 → 搜索词 × 搜索型源 → 入库 → 匹配所有项目 → 排队抓正文 / AI 研判
 *   runFeed     订阅源到期 → 抓最新列表 → 先补正文 → 匹配用到它的项目
 *   ingestItems 本机采集器或外部系统推送进来的内容（携程点评按项目的景点页采集，直接收进那个项目）
 *
 * 一条内容入库后会对「所有用到这个源的项目」做一次匹配，所以 A 项目搜到的报道如果也提到了
 * B 项目的景区，B 项目同样会收录（B 用严格匹配，A 用信任模式）。
 */
import { all, get, nowIso, run, tx } from "../db.ts";
import { config } from "../config.ts";
import { getCollectSettings } from "../settings.ts";
import { urlKey } from "../lib/normalize.ts";
import { backoffDelayMs } from "../lib/pool.ts";
import { compileRule, DocTexts, keywordHits, matchRule } from "./matcher.ts";
import { effectiveQueries, getProject, listProjects, ruleFor, type ProjectRow } from "./projects.ts";
import { cleanCollectorOptions, effectiveSources, getSource, isCollectorSource, isPageSource, listSources, markCollectorSeen, recordSourceResult, sourceApplies, sourceAvailability, sourceMode, type SourceRow } from "./sources.ts";
import { reviewSiteOf } from "./review-pages.ts";
import { executeSearch, http as baseHttp, throttled } from "./search/index.ts";
import { hostKeyOf } from "../lib/pool.ts";
import { fetchFeed, type ListConfig } from "./fetchers.ts";
import { fetchArticle } from "./content.ts";
import { createMention, getItemWithContent, queueContentFetch, SELECT_ITEM_WITH_BODY, upsertItem, type ItemRow, type ItemWithContent, type MentionInfo } from "./store.ts";
import { blockedBy, compileBlocklist, getGlobalBlocklist, isEmptyBlocklist, type CompiledBlocklist } from "./blocklist.ts";
import { runningFeeds, runningProjects } from "./state.ts";
import type { RawItem } from "./types.ts";
import { tagItems } from "../tibet/enrich.ts";
import { fetchPaperFeed, fetchWeiboUserFeed } from "./official.ts";
import { COLLECTOR_SITES, type CollectorOptions, type ProjectInput, type RunTask } from "../../shared/types.ts";

type Hooks = { afterRun: () => void };
let hooks: Hooks = { afterRun: () => undefined };
/** 采集结束后的回调（唤醒正文抓取与 AI 研判），由调度器设置 */
export function setRunnerHooks(h: Hooks): void {
  hooks = h;
}

/** 后台手动操作（重新匹配、补抓正文）之后也要唤醒这两个队列 */
export function kickWorkers(): void {
  hooks.afterRun();
}

/* ------------------------------------------------------------------ *
 * 采集记录
 * ------------------------------------------------------------------ */

export function startRun(kind: "project" | "feed" | "ingest", opts: { projectId?: number | null; sourceId?: string | null; trigger: string }): number {
  return run(
    "INSERT INTO runs (kind, project_id, source_id, trigger, started_at) VALUES (?, ?, ?, ?, ?)",
    kind, opts.projectId ?? null, opts.sourceId ?? null, opts.trigger, nowIso(),
  ).lastInsertRowid;
}

export function finishRun(id: number, r: { status: string; fetched: number; inserted: number; matched: number; error: string | null; tasks: RunTask[] }): void {
  run(
    "UPDATE runs SET finished_at = ?, status = ?, fetched = ?, inserted = ?, matched = ?, error = ?, detail = ? WHERE id = ?",
    nowIso(), r.status, r.fetched, r.inserted, r.matched, r.error ? r.error.slice(0, 500) : null, JSON.stringify(r.tasks).slice(0, 60_000), id,
  );
}

/* ------------------------------------------------------------------ *
 * 入库 + 匹配
 * ------------------------------------------------------------------ */

/**
 * runId：这批内容属于哪一轮采集（规则补录、正文补抓后的重新匹配没有 runId）。
 * anchored：内容来自发起项目自己的页面（携程景点页的点评）：对这个项目不看关键词、限定词、排除词，直接收录（黑名单照常生效）。
 */
export type ProcessContext = { via: MentionInfo["via"]; query: string | null; originProjectId: number | null; runId?: number | null; anchored?: boolean };
/** blocked：被作者 / 域名黑名单拦下的条数（全局黑名单整条丢弃；项目黑名单只算本来会收进该项目的） */
export type ProcessResult = { inserted: number; matched: number; blocked: number };

/** 用到这个源的项目；发起本次采集的项目即使已停用也算（停用只是不再自动采集，手动采集仍要收录）。 */
function projectsFor(source: SourceRow, projects: ProjectRow[], originProjectId: number | null = null): ProjectRow[] {
  return projects.filter((p) => (p.enabled || p.id === originProjectId) && sourceApplies(source, p));
}

function mentionCount(itemId: number): number {
  return get<{ n: number }>("SELECT COUNT(*) AS n FROM mentions WHERE item_id = ? AND deleted_at IS NULL", itemId)?.n ?? 0;
}

export function processItems(items: RawItem[], source: SourceRow, ctx: ProcessContext): ProcessResult {
  const projects = projectsFor(source, listProjects(), ctx.originProjectId);
  const globalBlock = compileBlocklist(getGlobalBlocklist());
  const projectBlock = new Map(projects.map((p) => [p.id, compileBlocklist({ authors: p.blockedAuthors, domains: p.blockedDomains })]));
  let inserted = 0;
  let matched = 0;
  let blocked = 0;
  const touched: number[] = [];
  tx(() => {
    for (const raw of items) {
      // 全局黑名单：直接丢弃，不入库、不匹配、不送 AI
      if (raw.url && blockedBy(globalBlock, { author: raw.author, siteName: raw.siteName, url: raw.url })) {
        blocked += 1;
        continue;
      }
      const up = upsertItem(raw, source, ctx.runId ?? null);
      if (!up) continue;
      if (up.isNew) inserted += 1;
      touched.push(up.id);
      const texts = new DocTexts({ title: up.item.title, summary: up.item.summary, content: up.item.content });
      let blockedHere = false;
      for (const p of projects) {
        const origin = ctx.originProjectId === p.id;
        const anchored = origin && ctx.anchored === true;
        const res = anchored ? { terms: keywordHits(ruleFor(p), texts) } : matchRule(ruleFor(p), texts, origin ? ctx.query : null);
        if (!res) continue;
        if (itemBlocked(projectBlock.get(p.id)!, up.item)) {
          blockedHere = true;
          continue;
        }
        // 点评页面上的内容只对自己的项目记成 page；被别的项目按关键词匹配到的，和普通推送一样
        const via = anchored ? "page" : ctx.via === "page" ? "ingest" : ctx.via;
        const id = createMention(p, up.item, { via, query: origin ? ctx.query : null, terms: res.terms, runId: ctx.runId ?? null });
        if (id) matched += 1;
      }
      if (blockedHere) blocked += 1;
      if (source.fetchContent && mentionCount(up.id) > 0) queueContentFetch(up.item);
    }
  });
  // 地市、发布媒体、体裁、风险子类：入库时当场标注（报告和看板马上能用）
  tagItems(touched);
  return { inserted, matched, blocked };
}

function itemBlocked(list: CompiledBlocklist, item: ItemRow): boolean {
  return !isEmptyBlocklist(list) && blockedBy(list, { author: item.author, siteName: item.site_name, url: item.url }) !== null;
}

/** 某个项目实际生效的黑名单：全局 + 项目自己的 */
function blocklistFor(p: Pick<ProjectRow, "blockedAuthors" | "blockedDomains">, global = getGlobalBlocklist()): CompiledBlocklist {
  return compileBlocklist({ authors: [...global.authors, ...p.blockedAuthors], domains: [...global.domains, ...p.blockedDomains] });
}

/** 正文抓到后，用完整内容对其它项目再做一次严格匹配。 */
export function rematchItem(itemId: number): number {
  // 补到了正文：重新标注地市等（正文里才写出地名的很常见）
  tagItems([itemId]);
  const item = getItemWithContent(itemId);
  if (!item) return 0;
  const source = getSource(item.source_id);
  if (!source) return 0;
  const texts = new DocTexts({ title: item.title, summary: item.summary, content: item.content });
  const global = getGlobalBlocklist();
  let n = 0;
  for (const p of projectsFor(source, listProjects())) {
    const res = matchRule(ruleFor(p), texts);
    if (res && !itemBlocked(blocklistFor(p, global), item) && createMention(p, item, { via: "rematch", query: null, terms: res.terms })) n += 1;
  }
  return n;
}

const SCAN_LIMIT = 20_000;

/** 项目规则变化后：用新规则把最近 N 天库里的内容重新匹配一遍（只增不删）。 */
export function rematchProject(projectId: number, days = 30): number {
  const p = getProject(projectId);
  if (!p || !p.enabled) return 0;
  const since = new Date(Date.now() - days * 86_400_000).toISOString();
  const sources = new Map(listSources().map((s) => [s.id, s]));
  const rule = ruleFor(p);
  const block = blocklistFor(p);
  let n = 0;
  tx(() => {
    for (const item of all<ItemWithContent>(`${SELECT_ITEM_WITH_BODY} WHERE i.first_seen_at >= ? ORDER BY i.id DESC LIMIT ?`, since, SCAN_LIMIT)) {
      const s = sources.get(item.source_id);
      if (!s || !sourceApplies(s, p)) continue;
      const res = matchRule(rule, { title: item.title, summary: item.summary, content: item.content });
      if (res && !itemBlocked(block, item) && createMention(p, item, { via: "rematch", query: null, terms: res.terms })) n += 1;
    }
  });
  if (n) hooks.afterRun();
  return n;
}

export type PreviewSample = { title: string; url: string; siteName: string | null; platform: string; publishedAt: string | null; terms: string[] };

/** 规则预览：不写库，只看最近 N 天已入库内容里会命中哪些。 */
/** 规则预览：用正在编辑的规则（和黑名单）在最近 N 天的内容上试一遍；blocked = 规则能命中、但被黑名单拦下的条数 */
export function previewRule(
  input: Pick<ProjectInput, "keywords" | "mustWords" | "excludeWords"> & Partial<Pick<ProjectInput, "blockedAuthors" | "blockedDomains">>,
  days = 30,
): { scanned: number; matched: number; blocked: number; samples: PreviewSample[] } {
  const rule = compileRule(input);
  const block = blocklistFor({ blockedAuthors: input.blockedAuthors ?? [], blockedDomains: input.blockedDomains ?? [] });
  const since = new Date(Date.now() - days * 86_400_000).toISOString();
  // 按入库时间（有索引）取最近的；按发布时间排序要先把整个时间段读出来排序，数据多时慢几倍
  const rows = all<ItemWithContent>(`${SELECT_ITEM_WITH_BODY} WHERE i.first_seen_at >= ? ORDER BY i.first_seen_at DESC LIMIT ?`, since, SCAN_LIMIT);
  const samples: PreviewSample[] = [];
  let matched = 0;
  let blocked = 0;
  for (const item of rows) {
    const res = matchRule(rule, { title: item.title, summary: item.summary, content: item.content });
    if (!res) continue;
    if (itemBlocked(block, item)) {
      blocked += 1;
      continue;
    }
    matched += 1;
    if (samples.length < 20) {
      samples.push({ title: item.title, url: item.url, siteName: item.site_name, platform: item.platform, publishedAt: item.published_at, terms: res.terms });
    }
  }
  return { scanned: rows.length, matched, blocked, samples };
}

/* ------------------------------------------------------------------ *
 * 项目采集
 * ------------------------------------------------------------------ */

export type RunSummary = { runId: number; status: string; fetched: number; inserted: number; matched: number; tasks: RunTask[] };

function msg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export async function runProject(projectId: number, trigger: "schedule" | "manual" = "schedule"): Promise<RunSummary | null> {
  if (runningProjects.has(projectId)) return null;
  const project = getProject(projectId);
  if (!project) return null;
  runningProjects.add(projectId);
  const runId = startRun("project", { projectId, trigger });
  const tasks: RunTask[] = [];
  const log = (m: string) => console.log(`[project ${projectId}] ${m}`);
  try {
    const sources = effectiveSources(project).filter((s) => sourceMode(s.type) === "search" && s.type !== "local");
    const queries = effectiveQueries(project);
    const limit = getCollectSettings().resultsPerQuery;
    // 源与源之间并行，同一个源内按搜索词串行；站点调度器负责限速
    await Promise.all(
      sources.map(async (source) => {
        const availability = sourceAvailability(source);
        if (!availability.available) {
          tasks.push({ sourceId: source.id, sourceName: source.name, query: null, status: "skipped", fetched: 0, inserted: 0, matched: 0, error: availability.reason, ms: 0 });
          return;
        }
        let ok = 0;
        let fetched = 0;
        let consecutiveFails = 0;
        let lastError: string | null = null;
        for (const query of queries) {
          if (consecutiveFails >= 2) {
            tasks.push({ sourceId: source.id, sourceName: source.name, query, status: "skipped", fetched: 0, inserted: 0, matched: 0, error: "该源连续失败，本轮跳过", ms: 0 });
            continue;
          }
          const t0 = Date.now();
          try {
            const items = await executeSearch(source, query, limit, log);
            const r = processItems(items, source, { via: "search", query, originProjectId: project.id, runId });
            tasks.push({ sourceId: source.id, sourceName: source.name, query, status: "ok", fetched: items.length, inserted: r.inserted, matched: r.matched, blocked: r.blocked, error: null, ms: Date.now() - t0 });
            ok += 1;
            fetched += items.length;
            consecutiveFails = 0;
          } catch (err) {
            lastError = msg(err);
            consecutiveFails += 1;
            tasks.push({ sourceId: source.id, sourceName: source.name, query, status: "failed", fetched: 0, inserted: 0, matched: 0, error: lastError.slice(0, 300), ms: Date.now() - t0 });
            log(`${source.name}「${query}」失败：${lastError}`);
          }
        }
        if (queries.length) recordSourceResult(source.id, ok ? "ok" : "failed", ok ? null : lastError, fetched);
      }),
    );
    const sum = (k: "fetched" | "inserted" | "matched") => tasks.reduce((n, t) => n + t[k], 0);
    const attempted = tasks.filter((t) => t.status !== "skipped");
    const failed = attempted.filter((t) => t.status === "failed");
    const status = !attempted.length ? (tasks.length ? "failed" : "ok") : !failed.length ? "ok" : failed.length === attempted.length ? "failed" : "partial";
    const error = !attempted.length && tasks.length ? "没有可用的搜索源" : failed.length ? failed.map((t) => `${t.sourceName}：${t.error}`).slice(0, 3).join("；") : null;
    const summary: RunSummary = { runId, status, fetched: sum("fetched"), inserted: sum("inserted"), matched: sum("matched"), tasks };
    finishRun(runId, { ...summary, error });
    const next = new Date(Date.now() + project.intervalHours * 3_600_000).toISOString();
    run("UPDATE projects SET last_run_at = ?, last_status = ?, last_error = ?, next_run_at = CASE WHEN enabled = 1 THEN ? ELSE NULL END WHERE id = ?", nowIso(), status, error, next, project.id);
    return summary;
  } catch (err) {
    finishRun(runId, { status: "failed", fetched: 0, inserted: 0, matched: 0, error: msg(err), tasks });
    const next = new Date(Date.now() + project.intervalHours * 3_600_000).toISOString();
    run("UPDATE projects SET last_run_at = ?, last_status = 'failed', last_error = ?, next_run_at = CASE WHEN enabled = 1 THEN ? ELSE NULL END WHERE id = ?", nowIso(), msg(err), next, project.id);
    return null;
  } finally {
    runningProjects.delete(projectId);
    hooks.afterRun();
  }
}

/* ------------------------------------------------------------------ *
 * 订阅源采集
 * ------------------------------------------------------------------ */

const FEED_LIMIT = 50;
const FEED_CONTENT_PER_RUN = 20;

/** 订阅源先补正文再匹配：栏目页往往只有标题，景区名常常只出现在正文里。 */
async function fillNewContents(items: RawItem[]): Promise<number> {
  const fresh = items.filter((it) => !it.content && !get("SELECT 1 FROM items WHERE url_key = ?", urlKey(it.url))).slice(0, FEED_CONTENT_PER_RUN);
  let n = 0;
  await Promise.all(
    fresh.map(async (it) => {
      const a = await fetchArticle(it.url, { allowPrivate: config.allowPrivateUrls }).catch(() => null);
      if (!a) return;
      it.content = a.content;
      it.publishedAt ??= a.publishedAt;
      it.siteName ??= a.siteName;
      n += 1;
    }),
  );
  return n;
}

export async function runFeed(sourceId: string, trigger: "schedule" | "manual" = "schedule"): Promise<RunSummary | null> {
  const source = getSource(sourceId);
  if (!source || sourceMode(source.type) !== "feed" || runningFeeds.has(sourceId)) return null;
  // 微博账号源：没配 Cookie 或还没有账号 uid 时安静跳过（不记失败，免得连续报错推送预警），原因在信息源列表里显示
  if (source.type === "weibo_user" && !sourceAvailability(source).available) {
    run("UPDATE sources SET next_run_at = ? WHERE id = ?", new Date(Date.now() + source.intervalHours * 3_600_000).toISOString(), sourceId);
    return null;
  }
  runningFeeds.add(sourceId);
  const runId = startRun("feed", { sourceId, trigger });
  const t0 = Date.now();
  try {
    const log = (m: string) => console.log(`[feed ${source.id}] ${m}`);
    let items: RawItem[];
    if (source.type === "paper") items = await fetchPaperFeed(source, log);
    else if (source.type === "weibo_user") items = await fetchWeiboUserFeed(source, log);
    else {
      const cfg = source.config as unknown as ListConfig;
      items = await fetchFeed(throttled(hostKeyOf(cfg.url, source.id), 3_000, baseHttp()), source.type as "rss" | "html" | "json", cfg, FEED_LIMIT);
    }
    if (source.fetchContent && source.type !== "paper" && source.type !== "weibo_user") await fillNewContents(items);
    const r = processItems(items, source, { via: "feed", query: null, originProjectId: null, runId });
    const task: RunTask = { sourceId, sourceName: source.name, query: null, status: "ok", fetched: items.length, inserted: r.inserted, matched: r.matched, blocked: r.blocked, error: null, ms: Date.now() - t0 };
    finishRun(runId, { status: "ok", fetched: items.length, inserted: r.inserted, matched: r.matched, error: null, tasks: [task] });
    recordSourceResult(sourceId, "ok", null, items.length);
    run("UPDATE sources SET next_run_at = ? WHERE id = ?", new Date(Date.now() + source.intervalHours * 3_600_000).toISOString(), sourceId);
    return { runId, status: "ok", fetched: items.length, inserted: r.inserted, matched: r.matched, tasks: [task] };
  } catch (err) {
    const error = msg(err);
    const task: RunTask = { sourceId, sourceName: source.name, query: null, status: "failed", fetched: 0, inserted: 0, matched: 0, error, ms: Date.now() - t0 };
    finishRun(runId, { status: "failed", fetched: 0, inserted: 0, matched: 0, error, tasks: [task] });
    recordSourceResult(sourceId, "failed", error, 0);
    const delay = backoffDelayMs(source.intervalHours * 3_600_000, source.failStreak + 1);
    run("UPDATE sources SET next_run_at = ? WHERE id = ?", new Date(Date.now() + delay).toISOString(), sourceId);
    return { runId, status: "failed", fetched: 0, inserted: 0, matched: 0, tasks: [task] };
  } finally {
    runningFeeds.delete(sourceId);
    hooks.afterRun();
  }
}

/* ------------------------------------------------------------------ *
 * 外部推送（本机采集器、采购的数据服务）
 * ------------------------------------------------------------------ */

/** anchored：内容直接收进 projectId 这个项目，不看关键词（携程点评按项目的景点页采集；导入的数据已由采购的系统按关键词筛过） */
export type IngestInput = { sourceId: string; projectId: number | null; query: string | null; items: RawItem[]; anchored?: boolean };

export function ingestItems(input: IngestInput): ProcessResult & { runId: number } {
  const source = getSource(input.sourceId);
  if (!source) throw new Error(`信息源 ${input.sourceId} 不存在`);
  if (!source.enabled) throw new Error(`信息源「${source.name}」已停用`);
  if (isCollectorSource(source)) markCollectorSeen();
  const project = input.projectId ? getProject(input.projectId) : null;
  if (input.projectId && !project) throw new Error(`项目 ${input.projectId} 不存在`);
  const runId = startRun("ingest", { projectId: project?.id ?? null, sourceId: source.id, trigger: "ingest" });
  // 携程点评：采集器打开的是这个项目自己的景点页，点评不按关键词，直接收进这个项目
  const anchored = Boolean(project) && (isPageSource(source) || input.anchored === true);
  const r = processItems(input.items, source, { via: anchored ? "page" : "ingest", query: input.query, originProjectId: project?.id ?? null, runId, anchored });
  const task: RunTask = { sourceId: source.id, sourceName: source.name, query: input.query, status: "ok", fetched: input.items.length, inserted: r.inserted, matched: r.matched, blocked: r.blocked, error: null, ms: 0 };
  finishRun(runId, { status: "ok", fetched: input.items.length, inserted: r.inserted, matched: r.matched, error: null, tasks: [task] });
  recordSourceResult(source.id, "ok", null, input.items.length);
  hooks.afterRun();
  return { ...r, runId };
}

/** pages：按页面采集的平台（携程）要打开的页面，这时 queries 为空 */
export type CollectorTask = { site: string; sourceId: string; projectId: number; projectName: string; queries: string[]; pages?: string[]; options: CollectorOptions };

/**
 * 本机采集器要做的任务：每个启用的项目 × 用到的本机源，带上这个源设置的采集方式。
 * 抖音、小红书、黑猫投诉按项目搜索词搜；携程点评打开项目里填的景点页（没填就没有任务）。
 */
export function collectorTasks(): CollectorTask[] {
  // 固定顺序：抖音、小红书、携程、黑猫投诉
  const rank = (s: SourceRow) => (COLLECTOR_SITES as readonly unknown[]).indexOf(s.config.site);
  const locals = listSources().filter(isCollectorSource).sort((a, b) => rank(a) - rank(b) || a.id.localeCompare(b.id));
  const out: CollectorTask[] = [];
  for (const p of listProjects()) {
    if (!p.enabled) continue;
    for (const s of locals) {
      if (!sourceApplies(s, p)) continue;
      const site = String(s.config.site);
      const base = { site, sourceId: s.id, projectId: p.id, projectName: p.name, options: cleanCollectorOptions(s.config, site) };
      if (isPageSource(s)) {
        const pages = p.reviewPages.filter((u) => reviewSiteOf(u) === site);
        if (pages.length) out.push({ ...base, queries: [], pages });
      } else {
        out.push({ ...base, queries: effectiveQueries(p) });
      }
    }
  }
  return out;
}
