/**
 * 监测项目：增删改查、关键词规则缓存、列表统计。
 */
import { all, get, nowIso, parseJson, run } from "../db.ts";
import { getCollectSettings } from "../settings.ts";
import { cleanWordList, compileRule, queriesFromKeywords, RULE_LIMITS, type CompiledRule } from "./matcher.ts";
import { listSources } from "./sources.ts";
import { cleanBlocklist } from "./blocklist.ts";
import { cleanReviewPages } from "./review-pages.ts";
import { runningProjects } from "./state.ts";
import { AI_PROMPT_MAX, AI_ROLE_MAX, cleanAiPrompt, cleanAiRole, type DailyBucket, type ProjectInput, type ProjectView } from "../../shared/types.ts";

export type ProjectRow = ProjectInput & {
  id: number;
  createdAt: string;
  updatedAt: string;
  nextRunAt: string | null;
  lastRunAt: string | null;
  lastStatus: string | null;
  lastError: string | null;
};

type DbProject = {
  id: number;
  name: string;
  description: string;
  keywords: string;
  must_words: string;
  exclude_words: string;
  search_queries: string;
  source_ids: string;
  excluded_source_ids: string;
  blocked_authors: string;
  blocked_domains: string;
  review_pages: string;
  interval_hours: number;
  ai_enabled: number;
  ai_role: string;
  ai_prompt: string;
  enabled: number;
  next_run_at: string | null;
  last_run_at: string | null;
  last_status: string | null;
  last_error: string | null;
  created_at: string;
  updated_at: string;
};

function toRow(r: DbProject): ProjectRow {
  return {
    id: r.id,
    name: r.name,
    description: r.description,
    keywords: parseJson<string[]>(r.keywords, []),
    mustWords: parseJson<string[]>(r.must_words, []),
    excludeWords: parseJson<string[]>(r.exclude_words, []),
    searchQueries: parseJson<string[]>(r.search_queries, []),
    sourceIds: parseJson<string[]>(r.source_ids, []),
    excludedSourceIds: parseJson<string[]>(r.excluded_source_ids, []),
    blockedAuthors: parseJson<string[]>(r.blocked_authors, []),
    blockedDomains: parseJson<string[]>(r.blocked_domains, []),
    reviewPages: parseJson<string[]>(r.review_pages, []),
    intervalHours: r.interval_hours,
    aiEnabled: r.ai_enabled === 1,
    aiRole: r.ai_role ?? "",
    aiPrompt: r.ai_prompt ?? "",
    enabled: r.enabled === 1,
    nextRunAt: r.next_run_at,
    lastRunAt: r.last_run_at,
    lastStatus: r.last_status,
    lastError: r.last_error,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export function listProjects(): ProjectRow[] {
  return all<DbProject>("SELECT * FROM projects ORDER BY enabled DESC, id").map(toRow);
}

export function getProject(id: number): ProjectRow | null {
  const r = get<DbProject>("SELECT * FROM projects WHERE id = ?", id);
  return r ? toRow(r) : null;
}

/* ------------------------------------------------------------------ *
 * 规则缓存：项目更新后 updatedAt 变化，自动重新编译
 * ------------------------------------------------------------------ */

const ruleCache = new Map<number, { at: string; rule: CompiledRule }>();

export function ruleFor(p: ProjectRow): CompiledRule {
  const hit = ruleCache.get(p.id);
  if (hit && hit.at === p.updatedAt) return hit.rule;
  const rule = compileRule(p);
  ruleCache.set(p.id, { at: p.updatedAt, rule });
  return rule;
}

export function effectiveQueries(p: Pick<ProjectInput, "searchQueries" | "keywords">): string[] {
  return p.searchQueries.length ? p.searchQueries : queriesFromKeywords(p.keywords);
}

/* ------------------------------------------------------------------ *
 * 校验与写入
 * ------------------------------------------------------------------ */

/** 研判角色、补充提示词：整理空白；超长直接报错（截断会把一条口径截成半句） */
function promptText(v: unknown, prev: string | undefined, max: number, label: string, clean: (v: string) => string): string {
  if (v === undefined) return prev ?? "";
  if (v !== null && typeof v !== "string") throw new Error(`${label}必须是文字`);
  const text = clean(v ?? "");
  if (text.length > max) throw new Error(`${label}最多 ${max} 字（现在 ${text.length} 字）`);
  return text;
}

/** 研判角色与补充提示词（保存项目、预览提示词共用）；没传的沿用 prev */
export function aiFieldsOf(raw: Record<string, unknown>, prev?: Pick<ProjectInput, "aiRole" | "aiPrompt">): Pick<ProjectInput, "aiRole" | "aiPrompt"> {
  return {
    aiRole: promptText(raw.aiRole, prev?.aiRole, AI_ROLE_MAX, "研判角色", cleanAiRole),
    aiPrompt: promptText(raw.aiPrompt, prev?.aiPrompt, AI_PROMPT_MAX, "AI 研判补充提示词", cleanAiPrompt),
  };
}

export function validateProjectInput(raw: Record<string, unknown>, prev?: ProjectRow): ProjectInput {
  const name = typeof raw.name === "string" ? raw.name.trim().slice(0, 40) : prev?.name ?? "";
  if (!name) throw new Error("请填写项目名称");
  const keywords = raw.keywords === undefined && prev ? prev.keywords : cleanWordList(raw.keywords, "主体词");
  if (!keywords.length) throw new Error("至少填写一个主体词，例如景区名称");
  const pick = (key: keyof ProjectInput, label: string, max?: number, maxLen?: number) =>
    raw[key] === undefined && prev ? (prev[key] as string[]) : cleanWordList(raw[key], label, max, maxLen);
  const known = new Set(listSources().map((s) => s.id));
  const ids = (key: "sourceIds" | "excludedSourceIds") =>
    raw[key] === undefined && prev ? prev[key] : (Array.isArray(raw[key]) ? (raw[key] as unknown[]) : []).map(String).filter((id) => known.has(id));
  const hours = Number(raw.intervalHours ?? prev?.intervalHours ?? getCollectSettings().defaultIntervalHours);
  const blocked = cleanBlocklist({ authors: raw.blockedAuthors ?? prev?.blockedAuthors ?? [], domains: raw.blockedDomains ?? prev?.blockedDomains ?? [] });
  return {
    name,
    description: typeof raw.description === "string" ? raw.description.trim().slice(0, 500) : prev?.description ?? "",
    keywords,
    mustWords: pick("mustWords", "限定词"),
    excludeWords: pick("excludeWords", "排除词"),
    searchQueries: pick("searchQueries", "搜索词", RULE_LIMITS.queries, RULE_LIMITS.queryLength),
    sourceIds: [...new Set(ids("sourceIds"))],
    excludedSourceIds: [...new Set(ids("excludedSourceIds"))],
    blockedAuthors: blocked.authors,
    blockedDomains: blocked.domains,
    reviewPages: raw.reviewPages === undefined && prev ? prev.reviewPages : cleanReviewPages(raw.reviewPages),
    intervalHours: Number.isFinite(hours) ? Math.min(Math.max(hours, 1), 168) : 5,
    aiEnabled: raw.aiEnabled === undefined ? prev?.aiEnabled ?? true : Boolean(raw.aiEnabled),
    ...aiFieldsOf(raw, prev),
    enabled: raw.enabled === undefined ? prev?.enabled ?? true : Boolean(raw.enabled),
  };
}

function bindInput(p: ProjectInput): (string | number)[] {
  return [
    p.name,
    p.description,
    JSON.stringify(p.keywords),
    JSON.stringify(p.mustWords),
    JSON.stringify(p.excludeWords),
    JSON.stringify(p.searchQueries),
    JSON.stringify(p.sourceIds),
    JSON.stringify(p.excludedSourceIds),
    JSON.stringify(p.blockedAuthors),
    JSON.stringify(p.blockedDomains),
    JSON.stringify(p.reviewPages),
    p.intervalHours,
    p.aiEnabled ? 1 : 0,
    p.aiRole,
    p.aiPrompt,
    p.enabled ? 1 : 0,
  ];
}

export function createProject(input: ProjectInput): ProjectRow {
  const now = nowIso();
  const r = run(
    `INSERT INTO projects (name, description, keywords, must_words, exclude_words, search_queries, source_ids, excluded_source_ids,
       blocked_authors, blocked_domains, review_pages, interval_hours, ai_enabled, ai_role, ai_prompt, enabled, next_run_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ...bindInput(input),
    // 新项目尽快跑第一轮
    input.enabled ? now : null,
    now,
    now,
  );
  return getProject(r.lastInsertRowid)!;
}

export function updateProject(id: number, input: ProjectInput): ProjectRow {
  const prev = getProject(id);
  if (!prev) throw new Error("项目不存在");
  let next = prev.nextRunAt;
  if (!input.enabled) next = null;
  else if (!prev.enabled || !next || input.intervalHours !== prev.intervalHours) {
    const base = prev.lastRunAt ? Date.parse(prev.lastRunAt) : Date.now();
    next = new Date(Math.max(Date.now(), base + input.intervalHours * 3_600_000)).toISOString();
    if (!prev.lastRunAt) next = nowIso();
  }
  run(
    `UPDATE projects SET name = ?, description = ?, keywords = ?, must_words = ?, exclude_words = ?, search_queries = ?, source_ids = ?,
       excluded_source_ids = ?, blocked_authors = ?, blocked_domains = ?, review_pages = ?, interval_hours = ?, ai_enabled = ?, ai_role = ?, ai_prompt = ?,
       enabled = ?, next_run_at = ?, updated_at = ?
     WHERE id = ?`,
    ...bindInput(input),
    next,
    nowIso(),
    id,
  );
  return getProject(id)!;
}

export function deleteProject(id: number): void {
  run("DELETE FROM projects WHERE id = ?", id);
  ruleCache.delete(id);
}

/** 关键词是否变了（变了要重新匹配库里已有内容）。 */
export function rulesChanged(a: ProjectInput, b: ProjectInput): boolean {
  // 项目黑名单删掉一项后，重新匹配能把之前拦下、已经入库的内容补回来
  const key = (p: ProjectInput) => JSON.stringify([p.keywords, p.mustWords, p.excludeWords, p.sourceIds, p.excludedSourceIds, p.blockedAuthors, p.blockedDomains]);
  return key(a) !== key(b);
}

/* ------------------------------------------------------------------ *
 * 统计
 * ------------------------------------------------------------------ */

/**
 * 有效情感标签：人工校正优先；判为不相关的单独计；还没分析的算 pending。
 * 存在 mentions.label 列里，由触发器随研判结果、人工校正自动更新（见数据库迁移 v6），有索引。查询里舆情表的别名一律是 m。
 */
export const LABEL_SQL = "m.label";

/** 北京时间的日期（YYYY-MM-DD） */
export const DAY_SQL = (col: string) => `date(${col}, '+8 hours')`;

export function beijingDay(d: Date): string {
  return new Date(d.getTime() + 8 * 3_600_000).toISOString().slice(0, 10);
}

export function lastDays(n: number, now = new Date()): string[] {
  const out: string[] = [];
  for (let i = n - 1; i >= 0; i -= 1) out.push(beijingDay(new Date(now.getTime() - i * 86_400_000)));
  return out;
}

/** 所有项目的近 N 天按天统计，一次查完（项目列表每 30 秒轮询，不再每个项目各查一次） */
export function dailyBucketsByProject(projectIds: number[], days: number, now = new Date()): Map<number, DailyBucket[]> {
  const keys = lastDays(days, now);
  const since = new Date(Date.parse(keys[0]! + "T00:00:00+08:00")).toISOString();
  const out = new Map<number, Map<string, DailyBucket>>(projectIds.map((id) => [id, new Map(keys.map((k) => [k, { day: k, positive: 0, neutral: 0, negative: 0, pending: 0 }]))]));
  for (const r of all<{ project_id: number; day: string; label: string; n: number }>(
    `SELECT m.project_id, ${DAY_SQL("m.published_at")} AS day, ${LABEL_SQL} AS label, COUNT(*) AS n
       FROM mentions m WHERE m.published_at >= ? AND m.deleted_at IS NULL
      GROUP BY m.project_id, day, label`,
    since,
  )) {
    const b = out.get(r.project_id)?.get(r.day);
    if (b && (r.label === "positive" || r.label === "neutral" || r.label === "negative" || r.label === "pending")) b[r.label] += r.n;
  }
  return new Map([...out].map(([id, m]) => [id, [...m.values()]]));
}

export function dailyBuckets(projectId: number | null, days: number, now = new Date()): DailyBucket[] {
  const keys = lastDays(days, now);
  const since = new Date(Date.parse(keys[0]! + "T00:00:00+08:00")).toISOString();
  const rows = all<{ day: string; label: string; n: number }>(
    `SELECT ${DAY_SQL("m.published_at")} AS day, ${LABEL_SQL} AS label, COUNT(*) AS n
       FROM mentions m WHERE m.published_at >= ? AND m.deleted_at IS NULL ${projectId === null ? "" : "AND m.project_id = ?"}
      GROUP BY day, label`,
    ...(projectId === null ? [since] : [since, projectId]),
  );
  const map = new Map(keys.map((k) => [k, { day: k, positive: 0, neutral: 0, negative: 0, pending: 0 } as DailyBucket]));
  for (const r of rows) {
    const b = map.get(r.day);
    if (!b || r.label === "irrelevant") continue;
    if (r.label === "positive" || r.label === "neutral" || r.label === "negative" || r.label === "pending") b[r.label] += r.n;
  }
  return [...map.values()];
}

export type WeekStats = ProjectView["stats"]["week"];
export const emptyWeek = (): WeekStats => ({ positive: 0, neutral: 0, negative: 0, pending: 0, highRisk: 0 });

/** 各项目近 7 天（往前推 7×24 小时，按发布时间）各情感条数与高风险条数，只计相关的。项目状态（预警 / 关注 / 平稳）按它判断 */
export function weekStatsByProject(now = new Date()): Map<number, WeekStats> {
  const weekAgo = new Date(now.getTime() - 7 * 86_400_000).toISOString();
  const week = new Map<number, WeekStats>();
  // 分组字段前的 + 号：让 SQLite 按时间范围走索引；不加的话它为了省掉分组排序会去扫全表（30 万条时 600ms 对 7ms）
  for (const r of all<{ project_id: number; label: string; n: number; high: number }>(
    `SELECT m.project_id, ${LABEL_SQL} AS label, COUNT(*) AS n, SUM(CASE WHEN m.risk = 'high' THEN 1 ELSE 0 END) AS high
       FROM mentions m WHERE m.published_at >= ? AND m.deleted_at IS NULL GROUP BY +m.project_id, +${LABEL_SQL}`,
    weekAgo,
  )) {
    const w = week.get(r.project_id) ?? emptyWeek();
    if (r.label === "positive" || r.label === "neutral" || r.label === "negative" || r.label === "pending") w[r.label] += r.n;
    if (r.label !== "irrelevant") w.highRisk += r.high;
    week.set(r.project_id, w);
  }
  return week;
}

export function toProjectViews(rows: ProjectRow[], now = new Date()): ProjectView[] {
  if (!rows.length) return [];
  const dayAgo = new Date(now.getTime() - 86_400_000).toISOString();
  const weekAgo = new Date(now.getTime() - 7 * 86_400_000).toISOString();
  const agg = new Map(
    all<{ project_id: number; total: number; last24h: number; unread: number; pending_ai: number }>(
      `SELECT m.project_id,
              SUM(CASE WHEN ${LABEL_SQL} != 'irrelevant' THEN 1 ELSE 0 END) AS total,
              SUM(CASE WHEN m.matched_at >= ? AND ${LABEL_SQL} != 'irrelevant' THEN 1 ELSE 0 END) AS last24h,
              SUM(CASE WHEN m.state = 'new' AND ${LABEL_SQL} != 'irrelevant' THEN 1 ELSE 0 END) AS unread,
              SUM(CASE WHEN m.ai_status = 'pending' THEN 1 ELSE 0 END) AS pending_ai
         FROM mentions m WHERE m.deleted_at IS NULL GROUP BY m.project_id`,
      dayAgo,
    ).map((r) => [r.project_id, r]),
  );
  const week = weekStatsByProject(now);
  const daily = dailyBucketsByProject(rows.map((p) => p.id), 14, now);
  const lastNegative = new Map<number, { id: number; title: string; publishedAt: string }>();
  for (const r of all<{ project_id: number; id: number; title: string; published_at: string }>(
    `SELECT m.project_id, m.id, i.title, m.published_at FROM mentions m JOIN items i ON i.id = m.item_id
      WHERE m.published_at >= ? AND m.deleted_at IS NULL AND (${LABEL_SQL}) = 'negative' ORDER BY m.published_at DESC`,
    weekAgo,
  )) {
    if (!lastNegative.has(r.project_id)) lastNegative.set(r.project_id, { id: r.id, title: r.title, publishedAt: r.published_at });
  }
  return rows.map((p) => {
    const a = agg.get(p.id);
    return {
      ...p,
      running: runningProjects.has(p.id),
      effectiveQueries: effectiveQueries(p),
      stats: {
        total: a?.total ?? 0,
        last24h: a?.last24h ?? 0,
        unread: a?.unread ?? 0,
        pendingAi: a?.pending_ai ?? 0,
        week: week.get(p.id) ?? emptyWeek(),
        lastNegative: lastNegative.get(p.id) ?? null,
        daily: daily.get(p.id) ?? [],
      },
    };
  });
}
