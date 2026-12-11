/**
 * 读模型：舆情列表、详情、统计、总览、采集记录、导出。管理后台与开放接口共用。
 */
import { all, get, nowIso, parseJson, run, type Param } from "./db.ts";
import { aiReady, cookieStatus, getAlertRules } from "./settings.ts";
import { sceneStatus } from "./ai/router.ts";
import { LABEL_SQL, dailyBuckets, getProject, listProjects, toProjectViews } from "./collect/projects.ts";
import { compileTerm, findHits, type CompiledTerm, type HitKind } from "./lib/text.ts";
import { getItemComments } from "./collect/store.ts";
import { listSources, sourceAvailability } from "./collect/sources.ts";
import { collectorLastSeen, listCollectors } from "./collect/collectors.ts";
import { isSchedulerOn } from "./collect/state.ts";
import { openAlerts } from "./alerts/engine.ts";
import { toCsv } from "./lib/csv.ts";
import { entryHighlightWords, isExpression } from "./collect/matcher.ts";
import { TAG_COLUMNS_SQL, heavySql, levelOf, levelSql, reprintCounts, spreadOfRow, tagsOfRow, type TagColumns } from "./tibet/tags.ts";
import {
  PLATFORM_LABEL,
  PUBLISHER_LABEL,
  RISK_LABEL,
  SENTIMENT_TEXT,
  isPlatform,
  sentimentLabel,
  GENRES,
  OPINION_LEVEL_TEXT,
  type ItemFilter,
  type ItemView,
  type MentionDetail,
  type MentionFilter,
  type MentionView,
  type Metrics,
  type OverviewResponse,
  type Paged,
  type Platform,
  type ProjectStats,
  type Publisher,
  type Risk,
  type RunTask,
  type RunView,
} from "../shared/types.ts";

type MentionRow = {
  id: number;
  project_id: number;
  item_id: number;
  via: string;
  query: string | null;
  terms: string;
  matched_at: string;
  published_at: string;
  ai_status: string;
  relevant: number | null;
  sentiment: number | null;
  category: string | null;
  risk: string | null;
  publisher: string | null;
  ai_summary: string | null;
  ai_reason: string | null;
  ai_model: string | null;
  ai_at: string | null;
  ai_error: string | null;
  manual_sentiment: number | null;
  manual_relevant: number | null;
  state: string;
  note: string | null;
  updated_at: string;
  run_id: number | null;
  deleted_at: string | null;
  title: string;
  url: string;
  item_summary: string;
  author: string | null;
  site_name: string | null;
  item_platform: string;
  source_id: string;
  item_published_at: string | null;
  first_seen_at: string;
  image_url: string | null;
  metrics: string;
  content_status: string;
  title_fp: string;
  source_name: string | null;
  project_name: string;
  label: string;
  region: string | null;
  regions: string;
  media: string | null;
  media_level: string | null;
  genre: string | null;
  section: string | null;
  risk_tags: string;
  heavy_manual: number | null;
  tags_manual: string;
  metrics_at: string | null;
};

const SELECT_MENTION = `
  SELECT m.*, i.title, i.url, i.summary AS item_summary, i.author, i.site_name, i.platform AS item_platform,
         i.published_at AS item_published_at, i.first_seen_at, i.image_url, i.metrics, i.content_status,
         ${TAG_COLUMNS_SQL}, s.name AS source_name, p.name AS project_name
    FROM mentions m
    JOIN items i ON i.id = m.item_id
    JOIN projects p ON p.id = m.project_id
    LEFT JOIN sources s ON s.id = i.source_id`;

function bool(v: number | null): boolean | null {
  return v === null ? null : v === 1;
}

/** 内容的标注和统一口径的传播数据 */
function tagFields(r: TagColumns, reprints: Map<string, number>, title: string) {
  const cols: TagColumns = { ...r, title };
  const spread = spreadOfRow(cols, reprints);
  return { spread, tags: tagsOfRow(cols, spread) };
}

function toMentionView(r: MentionRow, dupCount = 0, reprints: Map<string, number> = new Map()): MentionView {
  const effScore = r.manual_sentiment ?? r.sentiment;
  const effRelevant = r.manual_relevant ?? r.relevant;
  const platform = (isPlatform(r.item_platform) ? r.item_platform : "other") as Platform;
  const { spread, tags } = tagFields(r, reprints, r.title);
  const label = (["positive", "neutral", "negative", "pending", "irrelevant"].includes(r.label) ? r.label : "pending") as Parameters<typeof levelOf>[0];
  return {
    id: r.id,
    projectId: r.project_id,
    projectName: r.project_name,
    matchedAt: r.matched_at,
    updatedAt: r.updated_at,
    via: (["search", "feed", "ingest", "rematch", "manual", "page"].includes(r.via) ? r.via : "search") as MentionView["via"],
    query: r.query,
    terms: parseJson<string[]>(r.terms, []),
    state: r.state === "read" ? "read" : "new",
    ai: {
      status: (["pending", "done", "failed", "skipped"].includes(r.ai_status) ? r.ai_status : "pending") as MentionView["ai"]["status"],
      relevant: bool(r.relevant),
      score: r.sentiment,
      category: r.category,
      risk: (r.risk as Risk | null) ?? null,
      publisher: (r.publisher as Publisher | null) ?? null,
      summary: r.ai_summary,
      reason: r.ai_reason,
      model: r.ai_model,
      at: r.ai_at,
      error: r.ai_error,
    },
    manual: { score: r.manual_sentiment, relevant: bool(r.manual_relevant), note: r.note },
    effective: { score: effScore, label: effRelevant === 0 ? null : sentimentLabel(effScore), relevant: bool(effRelevant) },
    dupCount,
    level: levelOf(label, spread, platform),
    runId: r.run_id,
    deletedAt: r.deleted_at,
    item: {
      id: r.item_id,
      title: r.title,
      url: r.url,
      summary: r.item_summary,
      author: r.author,
      siteName: r.site_name,
      platform,
      sourceId: r.source_id,
      sourceName: r.source_name ?? r.source_id,
      publishedAt: r.item_published_at,
      firstSeenAt: r.first_seen_at,
      imageUrl: r.image_url,
      metrics: parseJson<Metrics>(r.metrics, {}),
      contentStatus: r.content_status,
      tags,
      spread,
    },
  };
}

/* ------------------------------------------------------------------ *
 * 列表
 * ------------------------------------------------------------------ */

export type ListScope = { projectId?: number | null; projectIds?: number[] | null; updatedSince?: string | null; fold?: boolean };

function escapeLike(s: string): string {
  return s.replace(/[\\%_]/g, (c) => "\\" + c);
}

function buildWhere(filter: MentionFilter, scope: ListScope): { where: string; params: Param[] } {
  const clauses: string[] = [];
  const params: Param[] = [];
  if (scope.projectId) {
    clauses.push("m.project_id = ?");
    params.push(scope.projectId);
  }
  if (scope.projectIds) {
    if (!scope.projectIds.length) clauses.push("0");
    else {
      clauses.push(`m.project_id IN (${scope.projectIds.map(() => "?").join(",")})`);
      params.push(...scope.projectIds);
    }
  }
  if (scope.updatedSince) {
    clauses.push("m.updated_at > ?");
    params.push(scope.updatedSince);
  }
  const since = filter.since ?? (filter.days ? new Date(Date.now() - filter.days * 86_400_000).toISOString() : null);
  if (since) {
    clauses.push("m.published_at >= ?");
    params.push(since);
  }
  if (filter.until) {
    clauses.push("m.published_at < ?");
    params.push(filter.until);
  }
  if (filter.label) {
    clauses.push(`(${LABEL_SQL}) = ?`);
    params.push(filter.label);
  } else if (filter.relevance === "irrelevant") {
    clauses.push(`(${LABEL_SQL}) = 'irrelevant'`);
  } else if (filter.relevance !== "all") {
    clauses.push(`(${LABEL_SQL}) != 'irrelevant'`);
  }
  if (filter.platform) {
    clauses.push("m.platform = ?");
    params.push(filter.platform);
  }
  if (filter.sourceId) {
    clauses.push("m.source_id = ?");
    params.push(filter.sourceId);
  }
  if (filter.risk) {
    clauses.push("m.risk = ?");
    params.push(filter.risk);
  }
  if (filter.state === "deleted") {
    clauses.push("m.deleted_at IS NOT NULL");
  } else {
    // 增量同步要把删除也同步给调用方（带 deleted 标记），其余场景不显示回收站里的条目
    if (!scope.updatedSince) clauses.push("m.deleted_at IS NULL");
    if (filter.state === "new" || filter.state === "read") {
      clauses.push("m.state = ?");
      params.push(filter.state);
    }
  }
  if (filter.runId) {
    clauses.push("m.run_id = ?");
    params.push(filter.runId);
  }
  if (filter.aiStatus) {
    clauses.push("m.ai_status = ?");
    params.push(filter.aiStatus);
  }
  if (filter.region) {
    if (filter.region === "全域") clauses.push("i.region = '全域'");
    else {
      clauses.push("(i.region = ? OR EXISTS (SELECT 1 FROM json_each(i.regions) WHERE value = ?))");
      params.push(filter.region, filter.region);
    }
  }
  if (filter.media) {
    if (filter.media === "*") clauses.push("i.media IS NOT NULL");
    else {
      clauses.push("i.media = ?");
      params.push(filter.media);
    }
  }
  if (filter.level) {
    const l = levelSql(filter.level);
    clauses.push(l.sql);
    params.push(...l.params);
  }
  if (filter.heavy) {
    const h = heavySql();
    clauses.push(h.sql);
    params.push(...h.params);
  }
  if (filter.q?.trim()) {
    const like = `%${escapeLike(filter.q.trim())}%`;
    clauses.push("(i.title LIKE ? ESCAPE '\\' OR i.summary LIKE ? ESCAPE '\\' OR m.ai_summary LIKE ? ESCAPE '\\' OR i.site_name LIKE ? ESCAPE '\\' OR i.author LIKE ? ESCAPE '\\')");
    params.push(like, like, like, like, like);
  }
  if (scope.fold) {
    // 转载折叠：同一项目里标题指纹相同的，只保留最早入库的一条
    // 写成「不存在更早的同组条目」，走 (project_id, title_fp, deleted_at, id) 索引，每行一次索引查找；
    // 只看未删除的条目时用更简单的条件（索引里直接定位 deleted_at IS NULL）
    const liveOnly = filter.state !== "deleted" && !scope.updatedSince;
    clauses.push(
      liveOnly
        ? `(m.title_fp = '' OR NOT EXISTS (SELECT 1 FROM mentions m2 WHERE m2.project_id = m.project_id AND m2.title_fp = m.title_fp AND m2.deleted_at IS NULL AND m2.id < m.id))`
        : `(m.title_fp = '' OR NOT EXISTS (SELECT 1 FROM mentions m2 WHERE m2.project_id = m.project_id AND m2.title_fp = m.title_fp AND (m2.deleted_at IS NULL) = (m.deleted_at IS NULL) AND m2.id < m.id))`,
    );
  }
  return { where: clauses.length ? `WHERE ${clauses.join(" AND ")}` : "", params };
}

/** 查询条件里有没有用到内容表（别名 i）的字段 */
function usesItems(where: string): boolean {
  return /\bi\./.test(where);
}

function orderBy(filter: MentionFilter, scope: ListScope): string {
  if (scope.updatedSince !== undefined && scope.updatedSince !== null) return "ORDER BY m.updated_at ASC, m.id ASC";
  if (filter.sort === "matched") return "ORDER BY m.matched_at DESC, m.id DESC";
  if (filter.sort === "score") return "ORDER BY COALESCE(m.manual_sentiment, m.sentiment, 9) ASC, m.published_at DESC, m.id DESC";
  return "ORDER BY m.published_at DESC, m.id DESC";
}

function dupCounts(rows: MentionRow[]): Map<string, number> {
  const fps = [...new Set(rows.map((r) => r.title_fp).filter(Boolean))];
  const projects = [...new Set(rows.map((r) => r.project_id))];
  const out = new Map<string, number>();
  if (!fps.length) return out;
  for (const r of all<{ project_id: number; title_fp: string; n: number }>(
    `SELECT m.project_id, m.title_fp, COUNT(*) AS n FROM mentions m
      WHERE m.project_id IN (${projects.map(() => "?").join(",")}) AND m.title_fp IN (${fps.map(() => "?").join(",")}) AND m.deleted_at IS NULL
      GROUP BY m.project_id, m.title_fp`,
    ...projects,
    ...fps,
  )) {
    out.set(`${r.project_id}|${r.title_fp}`, r.n - 1);
  }
  return out;
}

export function listMentions(filter: MentionFilter, scope: ListScope, page = 1, pageSize = 30): Paged<MentionView> {
  const size = Math.min(Math.max(Math.round(pageSize) || 30, 1), 1000);
  const p = Math.max(Math.round(page) || 1, 1);
  const { where, params } = buildWhere(filter, scope);
  // 计数只在条件用到内容表的字段（搜索）时才关联内容表
  const total = get<{ n: number }>(`SELECT COUNT(*) AS n FROM mentions m ${usesItems(where) ? "JOIN items i ON i.id = m.item_id" : ""} ${where}`, ...params)?.n ?? 0;
  const rows = all<MentionRow>(`${SELECT_MENTION} ${where} ${orderBy(filter, scope)} LIMIT ? OFFSET ?`, ...params, size, (p - 1) * size);
  const dups = dupCounts(rows);
  const reprints = reprintCounts(rows.map((r) => r.title_fp));
  return { items: rows.map((r) => toMentionView(r, r.title_fp ? dups.get(`${r.project_id}|${r.title_fp}`) ?? 0 : 0, reprints)), total, page: p, pageSize: size };
}

export function getMention(id: number): MentionView | null {
  const r = get<MentionRow>(`${SELECT_MENTION} WHERE m.id = ?`, id);
  if (!r) return null;
  return toMentionView(r, r.title_fp ? dupCounts([r]).get(`${r.project_id}|${r.title_fp}`) ?? 0 : 0, reprintCounts([r.title_fp]));
}

export function getMentionDetail(id: number): MentionDetail | null {
  const view = getMention(id);
  if (!view) return null;
  const content = get<{ content: string }>("SELECT content FROM item_bodies WHERE item_id = ?", view.item.id)?.content ?? "";
  const terms = highlightTerms(view);
  return {
    ...view,
    content,
    comments: getItemComments(view.item.id),
    highlights: { title: findHits(view.item.title, terms, 50), summary: findHits(view.item.summary, terms, 100), content: findHits(content, terms, 500) },
  };
}

/**
 * 详情里要高亮的词：项目现在的主体词、限定词，加上入库时命中的词（关键词改过也能看出当初为什么收录）。
 * 「九寨沟+门票」拆成两个词分别高亮；按搜索词收录（信任模式）的，搜索词按空格拆开。
 */
function highlightTerms(view: MentionView): { term: CompiledTerm; kind: HitKind }[] {
  const p = getProject(view.projectId);
  const out = new Map<string, { term: CompiledTerm; kind: HitKind }>();
  const add = (raw: string, kind: HitKind, splitSpaces = false) => {
    const parts = isExpression(raw) ? entryHighlightWords(raw) : raw.split(splitSpaces ? /\s*[+＋]\s*|\s+/ : /\s*[+＋]\s*/);
    for (const part of parts) {
      const t = compileTerm(part);
      if (t && !out.has(t.norm)) out.set(t.norm, { term: t, kind });
    }
  };
  for (const k of p?.keywords ?? []) add(k, "keyword");
  const trusted = view.terms.length === 1 && view.terms[0] === view.query;
  for (const k of view.terms) add(k, "keyword", trusted);
  for (const k of p?.mustWords ?? []) add(k, "must");
  return [...out.values()];
}

/** 同一篇报道的其它转载（同项目、同标题指纹） */
export function relatedMentions(id: number): MentionView[] {
  const r = get<{ project_id: number; title_fp: string }>("SELECT m.project_id, m.title_fp FROM mentions m WHERE m.id = ?", id);
  if (!r || !r.title_fp) return [];
  return all<MentionRow>(`${SELECT_MENTION} WHERE m.project_id = ? AND m.title_fp = ? AND m.id != ? AND m.deleted_at IS NULL ORDER BY m.published_at LIMIT 50`, r.project_id, r.title_fp, id).map((row) =>
    toMentionView(row),
  );
}

export type MentionPatch = { state?: "new" | "read"; manualScore?: number | null; manualRelevant?: boolean | null; note?: string | null; deleted?: boolean };

export function updateMention(id: number, patch: MentionPatch): MentionView | null {
  const sets: string[] = [];
  const params: Param[] = [];
  if (patch.state === "new" || patch.state === "read") {
    sets.push("state = ?");
    params.push(patch.state);
  }
  if (patch.manualScore !== undefined) {
    const v = patch.manualScore === null ? null : Math.round(Number(patch.manualScore));
    if (v !== null && !(v >= 1 && v <= 5)) throw new Error("分数必须是 1–5");
    sets.push("manual_sentiment = ?");
    params.push(v);
  }
  if (patch.manualRelevant !== undefined) {
    sets.push("manual_relevant = ?");
    params.push(patch.manualRelevant === null ? null : patch.manualRelevant ? 1 : 0);
  }
  if (patch.note !== undefined) {
    sets.push("note = ?");
    params.push(patch.note ? String(patch.note).slice(0, 500) : null);
  }
  if (patch.deleted !== undefined) {
    sets.push("deleted_at = ?");
    params.push(patch.deleted ? nowIso() : null);
  }
  if (!sets.length) return getMention(id);
  // 只改已读状态不算内容变化，不刷新 updated_at（开放接口按它做增量同步）
  const contentChanged = patch.manualScore !== undefined || patch.manualRelevant !== undefined || patch.note !== undefined || patch.deleted !== undefined;
  if (contentChanged) {
    sets.push("updated_at = ?");
    params.push(nowIso());
  }
  run(`UPDATE mentions SET ${sets.join(", ")} WHERE id = ?`, ...params, id);
  return getMention(id);
}

export function markAllRead(projectId: number): number {
  return run("UPDATE mentions SET state = 'read' WHERE project_id = ? AND state = 'new'", projectId).changes;
}

/* ------------------------------------------------------------------ *
 * 统计
 * ------------------------------------------------------------------ */

export function projectStats(projectId: number | null, days: number, scope: { projectIds?: number[] | null } = {}): ProjectStats {
  const d = Math.min(Math.max(Math.round(days) || 30, 1), 365);
  const since = new Date(Date.now() - d * 86_400_000).toISOString();
  const { where, params } = buildWhere({ since, relevance: "all" }, { projectId, projectIds: scope.projectIds ?? null });
  const from = `FROM mentions m ${usesItems(where) ? "JOIN items i ON i.id = m.item_id" : ""} ${where}`;
  const labels = { positive: 0, neutral: 0, negative: 0, pending: 0 };
  let irrelevant = 0;
  for (const r of all<{ label: string; n: number }>(`SELECT ${LABEL_SQL} AS label, COUNT(*) AS n ${from} GROUP BY label`, ...params)) {
    if (r.label === "irrelevant") irrelevant += r.n;
    else if (r.label in labels) labels[r.label as keyof typeof labels] += r.n;
  }
  const relevant = labels.positive + labels.neutral + labels.negative + labels.pending;
  const relevantWhere = `${from} AND (${LABEL_SQL}) != 'irrelevant'`;
  const avg = get<{ v: number | null }>(`SELECT AVG(COALESCE(m.manual_sentiment, m.sentiment)) AS v ${relevantWhere}`, ...params)?.v ?? null;
  const platforms = all<{ platform: string; count: number; negative: number }>(
    `SELECT m.platform AS platform, COUNT(*) AS count, SUM(CASE WHEN (${LABEL_SQL}) = 'negative' THEN 1 ELSE 0 END) AS negative
       ${relevantWhere} GROUP BY m.platform ORDER BY count DESC`,
    ...params,
  ).map((r) => ({ platform: (isPlatform(r.platform) ? r.platform : "other") as Platform, count: r.count, negative: r.negative }));
  const sources = all<{ source_id: string; name: string | null; count: number; negative: number }>(
    `SELECT m.source_id, (SELECT name FROM sources WHERE id = m.source_id) AS name, COUNT(*) AS count,
            SUM(CASE WHEN (${LABEL_SQL}) = 'negative' THEN 1 ELSE 0 END) AS negative
       ${relevantWhere} GROUP BY m.source_id ORDER BY count DESC LIMIT 12`,
    ...params,
  ).map((r) => ({ sourceId: r.source_id, sourceName: r.name ?? r.source_id, count: r.count, negative: r.negative }));
  const categories = all<{ category: string; count: number; negative: number }>(
    `SELECT COALESCE(m.category, '未分类') AS category, COUNT(*) AS count, SUM(CASE WHEN (${LABEL_SQL}) = 'negative' THEN 1 ELSE 0 END) AS negative
       ${relevantWhere} GROUP BY COALESCE(m.category, '未分类') ORDER BY count DESC`,
    ...params,
  );
  const risks = get<{ high: number | null; medium: number | null }>(
    `SELECT SUM(CASE WHEN m.risk = 'high' THEN 1 ELSE 0 END) AS high, SUM(CASE WHEN m.risk = 'medium' THEN 1 ELSE 0 END) AS medium ${relevantWhere}`,
    ...params,
  );
  return {
    days: d,
    total: relevant + irrelevant,
    relevant,
    irrelevant,
    labels,
    avgScore: avg === null ? null : Math.round(avg * 100) / 100,
    daily: dailyBuckets(projectId, Math.min(d, 90)),
    platforms,
    sources,
    categories,
    risks: { high: risks?.high ?? 0, medium: risks?.medium ?? 0 },
  };
}

export function overview(): OverviewResponse {
  const projects = toProjectViews(listProjects());
  const dayAgo = new Date(Date.now() - 86_400_000).toISOString();
  const t = get<{ last24h: number | null; negative24h: number | null; pending: number | null; unread: number | null }>(
    `SELECT SUM(CASE WHEN m.matched_at >= ? AND (${LABEL_SQL}) != 'irrelevant' THEN 1 ELSE 0 END) AS last24h,
            SUM(CASE WHEN m.matched_at >= ? AND (${LABEL_SQL}) = 'negative' THEN 1 ELSE 0 END) AS negative24h,
            SUM(CASE WHEN m.ai_status = 'pending' THEN 1 ELSE 0 END) AS pending,
            SUM(CASE WHEN m.state = 'new' AND (${LABEL_SQL}) != 'irrelevant' THEN 1 ELSE 0 END) AS unread
       FROM mentions m WHERE m.deleted_at IS NULL`,
    dayAgo,
    dayAgo,
  );
  const ai = sceneStatus("sentiment");
  const failingSources = listSources()
    .filter((s) => s.enabled)
    .map((s) => ({ s, a: sourceAvailability(s) }))
    .filter(({ s, a }) => s.lastStatus === "failed" || (!a.available && s.type !== "local"))
    .map(({ s, a }) => ({ id: s.id, name: s.name, error: a.available ? s.lastError : a.reason }));
  return {
    totals: {
      projects: projects.length,
      enabled: projects.filter((p) => p.enabled).length,
      last24h: t?.last24h ?? 0,
      negative24h: t?.negative24h ?? 0,
      pendingAi: t?.pending ?? 0,
      unread: t?.unread ?? 0,
    },
    projects,
    latestNegative: listMentions({ label: "negative", days: 7 }, { fold: true }, 1, 8).items,
    health: {
      aiReady: aiReady("sentiment"),
      aiModel: ai.primary?.name ?? null,
      aiDegraded: ai.degraded,
      failingSources,
      collector: (() => {
        const list = listCollectors(getAlertRules().collector.minutes);
        return { lastSeenAt: collectorLastSeen(), online: list.filter((c) => c.online).length, total: list.length };
      })(),
      scheduler: isSchedulerOn(),
      weibo: (() => {
        const w = cookieStatus().weibo;
        return w.configured ? w : null;
      })(),
      alerts: openAlerts(),
    },
  };
}

/* ------------------------------------------------------------------ *
 * 采集记录
 * ------------------------------------------------------------------ */

type RunRow = {
  id: number;
  kind: string;
  project_id: number | null;
  source_id: string | null;
  trigger: string;
  started_at: string;
  finished_at: string | null;
  status: string;
  fetched: number;
  inserted: number;
  matched: number;
  error: string | null;
  detail: string;
  project_name: string | null;
  source_name: string | null;
  has_results: number;
  has_items: number;
};

export function listRuns(filter: { projectId?: number; sourceId?: string; status?: string }, page = 1, pageSize = 30): Paged<RunView> {
  const clauses: string[] = [];
  const params: Param[] = [];
  if (filter.projectId) {
    clauses.push("r.project_id = ?");
    params.push(filter.projectId);
  }
  if (filter.sourceId) {
    clauses.push("(r.source_id = ? OR r.detail LIKE ?)");
    params.push(filter.sourceId, `%"sourceId":"${filter.sourceId.replace(/["%_\\]/g, "")}"%`);
  }
  if (filter.status) {
    clauses.push("r.status = ?");
    params.push(filter.status);
  }
  const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
  const size = Math.min(Math.max(pageSize, 1), 100);
  const p = Math.max(page, 1);
  const total = get<{ n: number }>(`SELECT COUNT(*) AS n FROM runs r ${where}`, ...params)?.n ?? 0;
  const rows = all<RunRow>(
    // has_results / has_items：这一轮还有能看的舆情 / 内容（升级前的采集没有记批次；也可能已被删除）
    `SELECT r.*, p.name AS project_name, s.name AS source_name,
            EXISTS (SELECT 1 FROM mentions m WHERE m.run_id = r.id AND m.deleted_at IS NULL) AS has_results,
            EXISTS (SELECT 1 FROM items i WHERE i.run_id = r.id) AS has_items
       FROM runs r
       LEFT JOIN projects p ON p.id = r.project_id LEFT JOIN sources s ON s.id = r.source_id
       ${where} ORDER BY r.id DESC LIMIT ? OFFSET ?`,
    ...params,
    size,
    (p - 1) * size,
  );
  return {
    items: rows.map((r) => ({
      id: r.id,
      kind: (r.kind === "feed" || r.kind === "ingest" ? r.kind : "project") as RunView["kind"],
      projectId: r.project_id,
      projectName: r.project_name,
      sourceId: r.source_id,
      sourceName: r.source_name,
      trigger: r.trigger,
      startedAt: r.started_at,
      finishedAt: r.finished_at,
      status: (["running", "ok", "partial", "failed"].includes(r.status) ? r.status : "failed") as RunView["status"],
      fetched: r.fetched,
      inserted: r.inserted,
      matched: r.matched,
      error: r.error,
      tasks: parseJson<RunTask[]>(r.detail, []),
      hasResults: Boolean(r.has_results),
      hasItems: Boolean(r.has_items),
    })),
    total,
    page: p,
    pageSize: size,
  };
}

/** 每个信息源被多少项目用到、近 7 天贡献了多少命中 */
export function sourceUsage(): Map<string, { projectCount: number; mentions7d: number }> {
  const out = new Map<string, { projectCount: number; mentions7d: number }>();
  const projects = listProjects().filter((p) => p.enabled);
  for (const s of listSources()) {
    const projectCount = projects.filter((p) => (s.scope === "public" ? !p.excludedSourceIds.includes(s.id) : p.sourceIds.includes(s.id))).length;
    out.set(s.id, { projectCount, mentions7d: 0 });
  }
  const weekAgo = new Date(Date.now() - 7 * 86_400_000).toISOString();
  for (const r of all<{ source_id: string; n: number }>(
    // + 号让 SQLite 按时间范围走索引，而不是为了省掉分组排序去扫全表
    "SELECT m.source_id, COUNT(*) AS n FROM mentions m WHERE m.matched_at >= ? AND m.deleted_at IS NULL GROUP BY +m.source_id",
    weekAgo,
  )) {
    const e = out.get(r.source_id);
    if (e) e.mentions7d = r.n;
  }
  return out;
}

/* ------------------------------------------------------------------ *
 * 导出
 * ------------------------------------------------------------------ */

function beijing(iso: string | null): string {
  if (!iso) return "";
  return new Date(Date.parse(iso) + 8 * 3_600_000).toISOString().slice(0, 16).replace("T", " ");
}

export function exportMentionsCsv(filter: MentionFilter, scope: ListScope): string {
  const rows: MentionView[] = [];
  for (let page = 1; page <= 50; page += 1) {
    const r = listMentions(filter, scope, page, 200);
    rows.push(...r.items);
    if (rows.length >= r.total || !r.items.length) break;
  }
  return toCsv(
    // 游客打分（携程点评等）加在最后，不打乱原来各列的位置
    ["项目", "标题", "链接", "平台", "来源", "作者", "发布时间", "情感", "分数", "类别", "风险", "发布主体", "AI 摘要", "研判理由", "命中词", "入库时间", "游客打分"],
    rows.map((m) => [
      m.projectName,
      m.item.title,
      m.item.url,
      PLATFORM_LABEL[m.item.platform],
      m.item.siteName || m.item.sourceName,
      m.item.author,
      beijing(m.item.publishedAt ?? m.item.firstSeenAt),
      m.effective.relevant === false ? "不相关" : m.effective.label ? SENTIMENT_TEXT[m.effective.label] : "待研判",
      m.effective.score,
      m.ai.category,
      m.ai.risk ? RISK_LABEL[m.ai.risk] : "",
      m.ai.publisher ? PUBLISHER_LABEL[m.ai.publisher] : "",
      m.ai.summary,
      m.ai.reason,
      m.terms.join("、"),
      beijing(m.matchedAt),
      m.item.metrics.rating ?? "",
    ]),
  );
}

/* ------------------------------------------------------------------ *
 * 内容库：所有采集到的原始内容（包括没有命中任何项目的）
 * ------------------------------------------------------------------ */

type ItemListRow = {
  id: number;
  url: string;
  title: string;
  summary: string;
  author: string | null;
  site_name: string | null;
  platform: string;
  source_id: string;
  source_name: string | null;
  published_at: string | null;
  first_seen_at: string;
  image_url: string | null;
  metrics: string;
  content_status: string;
  run_id: number | null;
  project_list: string | null;
  title_fp: string;
  region: string | null;
  regions: string;
  media: string | null;
  media_level: string | null;
  genre: string | null;
  section: string | null;
  risk_tags: string;
  heavy_manual: number | null;
  tags_manual: string;
  metrics_at: string | null;
};

const ALIVE_MENTION = "SELECT 1 FROM mentions mm WHERE mm.item_id = i.id AND mm.deleted_at IS NULL";

function toItemView(r: ItemListRow, reprints: Map<string, number> = new Map()): ItemView {
  const projects = parseJson<{ id: number | null; name: string | null }[]>(r.project_list, []).filter(
    (p): p is { id: number; name: string } => typeof p.id === "number" && typeof p.name === "string",
  );
  return {
    id: r.id,
    title: r.title,
    url: r.url,
    summary: r.summary,
    author: r.author,
    siteName: r.site_name,
    platform: (isPlatform(r.platform) ? r.platform : "other") as Platform,
    sourceId: r.source_id,
    sourceName: r.source_name ?? r.source_id,
    publishedAt: r.published_at,
    firstSeenAt: r.first_seen_at,
    imageUrl: r.image_url,
    metrics: parseJson<Metrics>(r.metrics, {}),
    contentStatus: r.content_status,
    ...tagFields(r, reprints, r.title),
    runId: r.run_id,
    projects,
  };
}

const SELECT_ITEM = `
  SELECT i.id, i.url, i.title, i.summary, i.author, i.site_name, i.platform, i.source_id, i.published_at, i.first_seen_at, i.image_url,
         i.metrics, i.content_status, i.run_id, i.title_fp, ${TAG_COLUMNS_SQL}, s.name AS source_name,
         (SELECT json_group_array(json_object('id', p.id, 'name', p.name)) FROM mentions mm JOIN projects p ON p.id = mm.project_id
           WHERE mm.item_id = i.id AND mm.deleted_at IS NULL) AS project_list
    FROM items i LEFT JOIN sources s ON s.id = i.source_id`;

export function listItems(filter: ItemFilter, page = 1, pageSize = 30): Paged<ItemView> {
  const clauses: string[] = [];
  const params: Param[] = [];
  if (filter.q?.trim()) {
    const like = `%${escapeLike(filter.q.trim())}%`;
    clauses.push("(i.title LIKE ? ESCAPE '\\' OR i.summary LIKE ? ESCAPE '\\' OR i.site_name LIKE ? ESCAPE '\\' OR i.url LIKE ? ESCAPE '\\')");
    params.push(like, like, like, like);
  }
  if (filter.sourceId) {
    clauses.push("i.source_id = ?");
    params.push(filter.sourceId);
  }
  if (filter.platform) {
    clauses.push("i.platform = ?");
    params.push(filter.platform);
  }
  if (filter.days) {
    clauses.push("i.first_seen_at >= ?");
    params.push(new Date(Date.now() - filter.days * 86_400_000).toISOString());
  }
  if (filter.runId) {
    clauses.push("i.run_id = ?");
    params.push(filter.runId);
  }
  if (filter.contentStatus) {
    clauses.push("i.content_status = ?");
    params.push(filter.contentStatus);
  }
  if (filter.matched === "none") clauses.push(`NOT EXISTS (${ALIVE_MENTION})`);
  if (filter.matched === "yes") clauses.push(`EXISTS (${ALIVE_MENTION})`);
  if (filter.projectId) {
    clauses.push(`EXISTS (${ALIVE_MENTION} AND mm.project_id = ?)`);
    params.push(filter.projectId);
  }
  const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
  const size = Math.min(Math.max(Math.round(pageSize) || 30, 1), 200);
  const p = Math.max(Math.round(page) || 1, 1);
  const total = get<{ n: number }>(`SELECT COUNT(*) AS n FROM items i ${where}`, ...params)?.n ?? 0;
  const rows = all<ItemListRow>(`${SELECT_ITEM} ${where} ORDER BY i.first_seen_at DESC, i.id DESC LIMIT ? OFFSET ?`, ...params, size, (p - 1) * size);
  const reprints = reprintCounts(rows.map((r) => r.title_fp));
  return { items: rows.map((r) => toItemView(r, reprints)), total, page: p, pageSize: size };
}

export function getItemDetail(id: number): (ItemView & { content: string; mentions: MentionView[] }) | null {
  const r = get<ItemListRow>(`${SELECT_ITEM} WHERE i.id = ?`, id);
  if (!r) return null;
  const content = get<{ content: string }>("SELECT content FROM item_bodies WHERE item_id = ?", id)?.content ?? "";
  const mentions = all<MentionRow>(`${SELECT_MENTION} WHERE m.item_id = ? AND m.deleted_at IS NULL ORDER BY m.id`, id).map((row) => toMentionView(row));
  return { ...toItemView(r, reprintCounts([r.title_fp])), content, mentions };
}
