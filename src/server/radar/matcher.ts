/**
 * 匹配中枢：把「新入库的内容」「主动搜索的结果」「历史回填」变成监控任务的命中记录。
 *
 * - 实时匹配：任何源新入库的条目，对所有启用的监控任务过一遍（主动搜索源的条目除外，见下）；
 * - 主动搜索：结果只匹配「发起搜索的人」名下的监控任务，发起任务本身不受来源范围限制；
 * - 回填：新建或改规则后按规则扫一遍历史，静默写入（不通知、不送 AI）；
 * - 预览 / 检索：同一套候选查询 + JS 判定，结论和实时匹配完全一致。
 *
 * 命中记录同时充当 AI 判定与通知的持久化队列：进程重启后从表里接着处理，不丢。
 */
import { all, get, getDb } from "../db.ts";
import { scopeAllows, validateRule, type RuleNode, type SourceScope } from "../../shared/radar-rule.ts";
import type { ItemBrief, MonitorAi, MonitorNotify, PreviewResult, PreviewSample } from "../../shared/radar-types.ts";
import { buildCandidateQuery } from "./rule-sql.ts";
import { compileRule, DocView, relevanceScore, termsForHighlight, type CompiledRule, type RadarDoc } from "./rule.ts";
import { highlightRanges, makeSnippet, parseSearchQuery } from "./text.ts";
import { getMonitor, monitorsRevision, rowToMonitor, type MonitorRow, type Owner } from "./store.ts";
import { computeNotifyAfter } from "./timeutil.ts";
import { isSearchSource } from "./ingest.ts";

export type ActiveMonitor = {
  id: number;
  ownerId: Owner;
  name: string;
  scope: SourceScope;
  rule: CompiledRule;
  ai: MonitorAi;
  notify: MonitorNotify;
};

let cache: { key: string; monitors: ActiveMonitor[] } | null = null;

function compileMonitor(row: MonitorRow): ActiveMonitor | null {
  const m = rowToMonitor(row);
  // 规则损坏时宁可停用，也不能退化成「空分组 = 命中全部」刷屏
  if (!validateRule(m.rule).ok) {
    console.error(`[radar] 监控任务 #${m.id} 规则无效，已跳过`);
    return null;
  }
  try {
    return { id: m.id, ownerId: m.ownerId, name: m.name, scope: m.sources, rule: compileRule(m.rule), ai: m.ai, notify: m.notify };
  } catch (err) {
    console.error(`[radar] 监控任务 #${m.id} 规则无法编译，已跳过:`, err instanceof Error ? err.message : err);
    return null;
  }
}

/** 启用中的监控任务（编译后的规则按版本缓存；其它进程改了表也能感知）。 */
export function activeMonitors(): ActiveMonitor[] {
  const sig = get<{ n: number; latest: string | null }>("SELECT COUNT(*) AS n, MAX(updated_at) AS latest FROM monitors WHERE enabled = 1");
  const key = `${monitorsRevision()}:${sig?.n ?? 0}:${sig?.latest ?? ""}`;
  if (cache?.key === key) return cache.monitors;
  const rows = all<MonitorRow>(
    "SELECT * FROM monitors WHERE enabled = 1 AND (owner_id IS NULL OR owner_id IN (SELECT id FROM users WHERE disabled = 0)) ORDER BY id",
  );
  const monitors = rows.map(compileMonitor).filter((m): m is ActiveMonitor => Boolean(m));
  cache = { key, monitors };
  return monitors;
}

type DocRow = {
  id: number;
  source_id: string;
  title: string;
  summary: string | null;
  content: string | null;
  author: string | null;
  url: string;
  category: string | null;
  kind: string | null;
  tags: string | null;
  score: number;
  published_at: string | null;
  first_seen_at: string | null;
  title_key: string | null;
  image_url: string | null;
};

export function rowToDoc(r: DocRow): RadarDoc {
  let tags: string[] = [];
  try {
    const v = JSON.parse(r.tags ?? "[]") as unknown;
    if (Array.isArray(v)) tags = v.filter((t): t is string => typeof t === "string");
  } catch {
    tags = [];
  }
  return {
    id: r.id,
    sourceId: r.source_id,
    title: r.title,
    summary: r.summary ?? "",
    content: r.content ?? "",
    author: r.author ?? "",
    url: r.url,
    category: r.category,
    kind: r.kind,
    tags,
    score: r.score ?? 0,
    publishedAt: r.published_at,
    seenAt: r.first_seen_at,
    titleKey: r.title_key,
    imageUrl: r.image_url,
  };
}

const DOC_COLUMNS =
  "id, source_id, title, summary, content, author, url, category, kind, tags, score, published_at, first_seen_at, title_key, image_url";

export function loadDocs(ids: readonly number[]): RadarDoc[] {
  const uniq = [...new Set(ids)].filter((n) => Number.isInteger(n) && n > 0);
  const out: RadarDoc[] = [];
  for (let i = 0; i < uniq.length; i += 300) {
    const chunk = uniq.slice(i, i + 300);
    out.push(
      ...all<DocRow>(`SELECT ${DOC_COLUMNS} FROM items WHERE status != 'ignored' AND id IN (${chunk.map(() => "?").join(",")})`, ...chunk).map(rowToDoc),
    );
  }
  return out;
}

/* ------------------------------------------------------------------ *
 * 写命中
 * ------------------------------------------------------------------ */

export type HitVia = "stream" | "search" | "backfill" | "rematch";
/** silent：记录命中但不通知（主动搜索任务首次运行建立基线时用，避免新任务一上来就刷屏） */
type PendingHit = { monitor: ActiveMonitor; doc: RadarDoc; terms: string[]; via: HitVia; silent?: boolean };

const DUP_WINDOW_MS = 72 * 3_600_000;

let afterInsert: ((monitorIds: number[]) => void) | null = null;
/** 写入命中后触发的回调（index.ts 用它唤醒 AI 与通知 worker，避免这里反向依赖它们）。 */
export function onHitsInserted(fn: ((monitorIds: number[]) => void) | null): void {
  afterInsert = fn;
}

export function insertHits(pending: PendingHit[], now = new Date()): number {
  if (!pending.length) return 0;
  const db = getDb();
  const nowIso = now.toISOString();
  const dupSince = new Date(now.getTime() - DUP_WINDOW_MS).toISOString();
  const findDup = db.prepare(
    `SELECT h.id FROM monitor_hits h JOIN items i ON i.id = h.item_id
      WHERE h.monitor_id = ? AND h.dup_of IS NULL AND h.item_id != ? AND i.title_key = ? AND h.matched_at >= ?
      ORDER BY h.id LIMIT 1`,
  );
  const insert = db.prepare(
    `INSERT OR IGNORE INTO monitor_hits
       (monitor_id, item_id, matched_at, via, terms, dup_of, state, ai_status, ai_next_at, notify_status, notify_after)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  let inserted = 0;
  const touched = new Set<number>();
  db.exec("BEGIN");
  try {
    for (const p of pending) {
      const { monitor: m, doc } = p;
      const key = doc.titleKey ?? "";
      const dup = key.length >= 4 && p.via !== "backfill"
        ? (findDup.get(m.id, doc.id, key, dupSince) as { id: number } | undefined)
        : undefined;
      let state = "new";
      let ai = "none";
      let aiNext: string | null = null;
      let notify = "none";
      let notifyAfter: string | null = null;
      if (p.via === "backfill") {
        state = "read";
      } else if (dup) {
        notify = m.notify.mode === "off" ? "none" : "skipped";
      } else {
        if (m.ai.enabled) {
          ai = "pending";
          aiNext = nowIso;
        }
        if (m.notify.mode !== "off" && !p.silent) {
          notify = m.ai.enabled ? "waiting" : "pending";
          if (notify === "pending") notifyAfter = computeNotifyAfter(m.notify, now);
        }
      }
      const res = insert.run(m.id, doc.id, nowIso, p.via, JSON.stringify(p.terms.slice(0, 20)), dup?.id ?? null, state, ai, aiNext, notify, notifyAfter);
      if (res.changes) {
        inserted += 1;
        touched.add(m.id);
      }
    }
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
  if (inserted && afterInsert) {
    try {
      afterInsert([...touched]);
    } catch (err) {
      console.error("[radar] 命中回调失败:", err instanceof Error ? err.message : err);
    }
  }
  return inserted;
}

/* ------------------------------------------------------------------ *
 * 实时匹配
 * ------------------------------------------------------------------ */

function collect(docs: RadarDoc[], monitors: ActiveMonitor[], via: HitVia, opts: { bypassScopeFor?: number } = {}): PendingHit[] {
  const pending: PendingHit[] = [];
  for (const doc of docs) {
    const view = new DocView(doc);
    for (const m of monitors) {
      const bypass = opts.bypassScopeFor === m.id;
      if (!bypass && !scopeAllows(m.scope, doc.sourceId)) continue;
      const terms = m.rule.match(view);
      if (terms) pending.push({ monitor: m, doc, terms, via });
    }
  }
  return pending;
}

/** 普通源新入库的条目：对所有启用的监控任务匹配。主动搜索源的条目交给 matchSearchResults。 */
export function matchFreshItems(ids: readonly number[]): number {
  if (!ids.length) return 0;
  const monitors = activeMonitors();
  if (!monitors.length) return 0;
  const docs = loadDocs(ids).filter((d) => !isSearchSource(d.sourceId));
  return insertHits(collect(docs, monitors, "stream"));
}

/**
 * 主动搜索结果：只匹配发起者（同一 owner）名下的监控任务；发起搜索的那个任务不受来源范围限制。
 * 其他人的监控任务看不到别人的搜索结果，避免泄露别人在搜什么。
 */
export function matchSearchResults(owner: Owner, issuingMonitorId: number, ids: readonly number[], opts: { baseline?: boolean } = {}): number {
  if (!ids.length) return 0;
  const monitors = activeMonitors().filter((m) => m.ownerId === owner);
  if (!monitors.length) return 0;
  // 同一 owner 的其他监控任务仍按各自的来源范围判断；已有命中由唯一约束去重
  const pending = collect(loadDocs(ids), monitors, "search", { bypassScopeFor: issuingMonitorId });
  // 任务首次运行：搜索结果里大多是「存量」内容，只记录不推送，从第二次运行起才通知新增
  if (opts.baseline) for (const p of pending) p.silent = true;
  return insertHits(pending);
}

/** AI 审核等改了分类/形态之后重新匹配（只会新增命中，不会撤销已有命中）。 */
export function rematchItems(ids: readonly number[]): number {
  if (!ids.length) return 0;
  const monitors = activeMonitors();
  if (!monitors.length) return 0;
  const docs = loadDocs(ids).filter((d) => !isSearchSource(d.sourceId));
  return insertHits(collect(docs, monitors, "rematch"));
}

/* ------------------------------------------------------------------ *
 * 回填 / 预览 / 检索
 * ------------------------------------------------------------------ */

export const SCAN_CAP = 4000;

let sourceNameCache: { at: number; map: Map<string, string> } | null = null;
/** 源名称表（30 秒缓存）。传入的 id 不在缓存里时（比如刚自动创建的主动搜索源）立即重读一次。 */
export function sourceNames(mustInclude: readonly string[] = []): Map<string, string> {
  const fresh = sourceNameCache && Date.now() - sourceNameCache.at < 30_000;
  const missing = sourceNameCache ? mustInclude.some((id) => !sourceNameCache!.map.has(id)) : true;
  if (fresh && !missing) return sourceNameCache!.map;
  const map = new Map(all<{ id: string; name: string }>("SELECT id, name FROM sources").map((r) => [r.id, r.name]));
  sourceNameCache = { at: Date.now(), map };
  return map;
}

export function toItemBrief(doc: RadarDoc, terms: readonly string[], names = sourceNames([doc.sourceId])): ItemBrief {
  const compiled = termsForHighlight(terms);
  const body = doc.summary || doc.content.slice(0, 1200);
  const snippet = makeSnippet(body, compiled, 180);
  return {
    id: doc.id,
    title: doc.title,
    url: doc.url,
    sourceId: doc.sourceId,
    sourceName: names.get(doc.sourceId) ?? doc.sourceId,
    author: doc.author || null,
    publishedAt: doc.publishedAt,
    seenAt: doc.seenAt,
    imageUrl: doc.imageUrl ?? null,
    category: doc.category,
    kind: doc.kind,
    titleRanges: highlightRanges(doc.title, compiled, 12),
    snippet: snippet.text,
    snippetRanges: snippet.ranges,
  };
}

type Evaluated = { doc: RadarDoc; terms: string[] };

function evaluateCandidates(rule: RuleNode, scope: SourceScope | undefined, opts: { days: number | null; excludeSearch: boolean; scanCap?: number }): {
  matched: Evaluated[];
  scanned: number;
  truncated: boolean;
  usesIndex: boolean;
} {
  const cap = opts.scanCap ?? SCAN_CAP;
  const since = opts.days ? new Date(Date.now() - opts.days * 86_400_000).toISOString() : null;
  const q = buildCandidateQuery(rule, { scope, sinceIso: since, limit: cap, excludeSearch: opts.excludeSearch });
  // 候选查询选出的列（CANDIDATE_COLUMNS）与 DocRow 一一对应
  const rows = all<DocRow>(q.sql, ...q.params);
  const compiled = compileRule(rule);
  const matched: Evaluated[] = [];
  for (const r of rows) {
    const doc = rowToDoc(r);
    if (scope && !scopeAllows(scope, doc.sourceId)) continue;
    const terms = compiled.match(new DocView(doc));
    if (terms) matched.push({ doc, terms });
  }
  return { matched, scanned: rows.length, truncated: rows.length >= cap, usesIndex: q.usesIndex };
}

/** 按规则扫历史，静默写入命中（不通知、不送 AI）。 */
export function backfillMonitor(monitorId: number, days: number): { scanned: number; matched: number; inserted: number } {
  const m = getMonitor(monitorId);
  if (!m || !m.enabled || days <= 0) return { scanned: 0, matched: 0, inserted: 0 };
  const active: ActiveMonitor = { id: m.id, ownerId: m.ownerId, name: m.name, scope: m.sources, rule: compileRule(m.rule), ai: m.ai, notify: m.notify };
  // 回填不碰主动搜索的内容：那些只属于发起搜索的人，站级任务也不例外
  const res = evaluateCandidates(m.rule, m.sources, { days: Math.min(days, 90), excludeSearch: true });
  const inserted = insertHits(res.matched.map((e) => ({ monitor: active, doc: e.doc, terms: e.terms, via: "backfill" as const })));
  return { scanned: res.scanned, matched: res.matched.length, inserted };
}

function dayOf(iso: string | null): string {
  return (iso ?? "").slice(0, 10) || "unknown";
}

/** 规则预览（回测）：不写库，返回命中数、按源/按天分布和样例。 */
export function previewRule(rule: RuleNode, scope: SourceScope, opts: { days: number; sampleLimit?: number; excludeSearch: boolean }): PreviewResult {
  const t0 = Date.now();
  const days = Math.min(Math.max(Math.round(opts.days), 1), 90);
  const res = evaluateCandidates(rule, scope, { days, excludeSearch: opts.excludeSearch });
  const names = sourceNames(res.matched.map((e) => e.doc.sourceId));
  const bySource = new Map<string, number>();
  const byDay = new Map<string, number>();
  for (const e of res.matched) {
    bySource.set(e.doc.sourceId, (bySource.get(e.doc.sourceId) ?? 0) + 1);
    const d = dayOf(e.doc.publishedAt ?? e.doc.seenAt);
    byDay.set(d, (byDay.get(d) ?? 0) + 1);
  }
  const samples: PreviewSample[] = res.matched.slice(0, Math.min(opts.sampleLimit ?? 30, 100)).map((e) => ({
    matchedTerms: e.terms,
    relevance: 0,
    item: toItemBrief(e.doc, e.terms, names),
  }));
  return {
    days,
    scanned: res.scanned,
    matched: res.matched.length,
    truncated: res.truncated,
    usesIndex: res.usesIndex,
    elapsedMs: Date.now() - t0,
    bySource: [...bySource.entries()].map(([sourceId, count]) => ({ sourceId, sourceName: names.get(sourceId) ?? sourceId, count })).sort((a, b) => b.count - a.count).slice(0, 20),
    byDay: [...byDay.entries()].map(([day, count]) => ({ day, count })).sort((a, b) => a.day.localeCompare(b.day)),
    samples,
  };
}

/** 检索框的一句话 → 规则树（可直接「保存为监控任务」）。 */
export function queryToRule(q: string): RuleNode | null {
  const parsed = parseSearchQuery(q);
  const children: RuleNode[] = [];
  const textTerms = parsed.include.filter((t) => !t.titleOnly).map((t) => t.term);
  const titleTerms = parsed.include.filter((t) => t.titleOnly).map((t) => t.term);
  if (textTerms.length) children.push({ type: "keywords", field: "text", values: textTerms, quantifier: "all" });
  if (titleTerms.length) children.push({ type: "keywords", field: "title", values: titleTerms, quantifier: "all" });
  if (!children.length) return null;
  if (parsed.exclude.length) children.push({ type: "keywords", field: "text", values: parsed.exclude, quantifier: "any", not: true });
  return { type: "group", op: "and", children };
}

export type SearchResult = {
  rule: RuleNode | null;
  total: number;
  scanned: number;
  truncated: boolean;
  usesIndex: boolean;
  elapsedMs: number;
  items: PreviewSample[];
};

/** 库内检索：全文索引召回 + 与规则同一套判定 + 相关度排序。 */
export function searchLibrary(q: string, opts: { days: number | null; limit: number; offset?: number; sort: "relevance" | "time"; excludeSearch: boolean; scope?: SourceScope }): SearchResult {
  const t0 = Date.now();
  const rule = queryToRule(q);
  if (!rule) return { rule: null, total: 0, scanned: 0, truncated: false, usesIndex: false, elapsedMs: 0, items: [] };
  const res = evaluateCandidates(rule, opts.scope, { days: opts.days, excludeSearch: opts.excludeSearch });
  const names = sourceNames(res.matched.map((e) => e.doc.sourceId));
  const now = Date.now();
  const scored = res.matched.map((e) => {
    const view = new DocView(e.doc);
    return { e, relevance: relevanceScore(view, termsForHighlight(e.terms), now) };
  });
  if (opts.sort === "relevance") scored.sort((a, b) => b.relevance - a.relevance);
  const offset = Math.max(0, opts.offset ?? 0);
  const items = scored.slice(offset, offset + opts.limit).map(({ e, relevance }) => ({
    matchedTerms: e.terms,
    relevance,
    item: toItemBrief(e.doc, e.terms, names),
  }));
  return { rule, total: res.matched.length, scanned: res.scanned, truncated: res.truncated, usesIndex: res.usesIndex, elapsedMs: Date.now() - t0, items };
}
