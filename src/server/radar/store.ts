/**
 * 监控任务与命中记录的存取层。
 * 只管读写与形状转换；校验和业务流程在 monitors.ts。
 */
import { all, get, run } from "../db.ts";
import { normalizeScope, type RuleNode, type SourceScope } from "../../shared/radar-rule.ts";
import {
  DEFAULT_MONITOR_AI,
  DEFAULT_MONITOR_NOTIFY,
  DEFAULT_MONITOR_SEARCH,
  type MonitorAi,
  type MonitorConfig,
  type MonitorNotify,
  type MonitorSearch,
  type MonitorStats,
  type MonitorView,
  type TaskView,
} from "../../shared/radar-types.ts";

export type Owner = number | null;

export type MonitorRow = {
  id: number;
  owner_id: number | null;
  name: string;
  description: string;
  enabled: number;
  rule: string;
  sources: string;
  search: string;
  ai: string;
  notify: string;
  rule_version: number;
  created_at: string;
  updated_at: string;
};

export type StoredMonitor = MonitorConfig & {
  id: number;
  ownerId: Owner;
  ruleVersion: number;
  createdAt: string;
  updatedAt: string;
};

function parseJson<T>(text: string, fallback: T): T {
  try {
    const v = JSON.parse(text) as unknown;
    return v && typeof v === "object" ? (v as T) : fallback;
  } catch {
    return fallback;
  }
}

export function rowToMonitor(row: MonitorRow): StoredMonitor {
  return {
    id: row.id,
    ownerId: row.owner_id,
    name: row.name,
    description: row.description,
    enabled: row.enabled === 1,
    rule: parseJson<RuleNode>(row.rule, { type: "group", op: "and", children: [] }),
    sources: normalizeScope(parseJson<SourceScope>(row.sources, { mode: "all", ids: [] })),
    search: { ...DEFAULT_MONITOR_SEARCH, ...parseJson<Partial<MonitorSearch>>(row.search, {}) },
    ai: { ...DEFAULT_MONITOR_AI, ...parseJson<Partial<MonitorAi>>(row.ai, {}) },
    notify: { ...DEFAULT_MONITOR_NOTIFY, ...parseJson<Partial<MonitorNotify>>(row.notify, {}) },
    ruleVersion: row.rule_version,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

const ownerClause = "owner_id IS ?";

export function getMonitorRow(id: number, owner?: Owner): MonitorRow | undefined {
  if (owner === undefined) return get<MonitorRow>("SELECT * FROM monitors WHERE id = ?", id);
  return get<MonitorRow>(`SELECT * FROM monitors WHERE id = ? AND ${ownerClause}`, id, owner);
}

export function getMonitor(id: number, owner?: Owner): StoredMonitor | null {
  const row = getMonitorRow(id, owner);
  return row ? rowToMonitor(row) : null;
}

export function listMonitorRows(owner: Owner): MonitorRow[] {
  return all<MonitorRow>(`SELECT * FROM monitors WHERE ${ownerClause} ORDER BY enabled DESC, updated_at DESC`, owner);
}

export function countMonitors(owner: Owner): number {
  return get<{ n: number }>(`SELECT COUNT(*) AS n FROM monitors WHERE ${ownerClause}`, owner)?.n ?? 0;
}

let revision = 0;
/** 进程内监控任务版本号：任何写入都会让匹配器重新加载规则。 */
export function monitorsRevision(): number {
  return revision;
}
function bump(): void {
  revision += 1;
}

function serialize(cfg: MonitorConfig) {
  return {
    rule: JSON.stringify(cfg.rule),
    sources: JSON.stringify(cfg.sources),
    search: JSON.stringify(cfg.search),
    ai: JSON.stringify(cfg.ai),
    notify: JSON.stringify(cfg.notify),
  };
}

export function insertMonitor(owner: Owner, cfg: MonitorConfig): number {
  const now = new Date().toISOString();
  const s = serialize(cfg);
  const res = run(
    `INSERT INTO monitors (owner_id, name, description, enabled, rule, sources, search, ai, notify, rule_version, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
    owner, cfg.name, cfg.description, cfg.enabled ? 1 : 0, s.rule, s.sources, s.search, s.ai, s.notify, now, now,
  );
  bump();
  return Number(res.lastInsertRowid);
}

export function updateMonitorRow(id: number, cfg: MonitorConfig, ruleChanged: boolean): void {
  const s = serialize(cfg);
  run(
    `UPDATE monitors SET name = ?, description = ?, enabled = ?, rule = ?, sources = ?, search = ?, ai = ?, notify = ?,
       rule_version = rule_version + ?, updated_at = ? WHERE id = ?`,
    cfg.name, cfg.description, cfg.enabled ? 1 : 0, s.rule, s.sources, s.search, s.ai, s.notify, ruleChanged ? 1 : 0,
    new Date().toISOString(), id,
  );
  bump();
}

export function setMonitorEnabled(id: number, enabled: boolean): void {
  run("UPDATE monitors SET enabled = ?, updated_at = ? WHERE id = ?", enabled ? 1 : 0, new Date().toISOString(), id);
  bump();
}

export function deleteMonitorRow(id: number): void {
  run("DELETE FROM monitors WHERE id = ?", id);
  bump();
}

/* ------------------------------------------------------------------ *
 * 统计
 * ------------------------------------------------------------------ */

function dayKey(d: Date, timezone: string): string {
  try {
    return new Intl.DateTimeFormat("en-CA", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
  } catch {
    return d.toISOString().slice(0, 10);
  }
}

export function monitorStats(ids: number[], timezone = "Asia/Shanghai"): Map<number, MonitorStats> {
  const out = new Map<number, MonitorStats>();
  if (!ids.length) return out;
  const marks = ids.map(() => "?").join(",");
  const now = new Date();
  const since7 = new Date(now.getTime() - 7 * 86_400_000).toISOString();
  const base = all<{
    monitor_id: number;
    total: number;
    unread: number;
    suppressed: number;
    pending_ai: number;
    pending_notify: number;
    last_hit: string | null;
  }>(
    `SELECT monitor_id,
            SUM(CASE WHEN dup_of IS NULL AND state IN ('new','read') THEN 1 ELSE 0 END) AS total,
            SUM(CASE WHEN dup_of IS NULL AND state = 'new' THEN 1 ELSE 0 END) AS unread,
            SUM(CASE WHEN state = 'suppressed' THEN 1 ELSE 0 END) AS suppressed,
            SUM(CASE WHEN ai_status = 'pending' THEN 1 ELSE 0 END) AS pending_ai,
            SUM(CASE WHEN notify_status IN ('pending','waiting') THEN 1 ELSE 0 END) AS pending_notify,
            MAX(matched_at) AS last_hit
       FROM monitor_hits WHERE monitor_id IN (${marks}) GROUP BY monitor_id`,
    ...ids,
  );
  const recent = all<{ monitor_id: number; matched_at: string }>(
    `SELECT monitor_id, matched_at FROM monitor_hits
      WHERE monitor_id IN (${marks}) AND matched_at >= ? AND dup_of IS NULL AND state IN ('new','read') AND via != 'backfill'`,
    ...ids,
    since7,
  );
  const days: string[] = [];
  for (let i = 6; i >= 0; i -= 1) days.push(dayKey(new Date(now.getTime() - i * 86_400_000), timezone));
  const today = days[6]!;
  for (const id of ids) {
    out.set(id, { total: 0, unread: 0, today: 0, suppressed: 0, pendingAi: 0, pendingNotify: 0, lastHitAt: null, daily: days.map(() => 0) });
  }
  for (const r of base) {
    const s = out.get(r.monitor_id)!;
    s.total = r.total ?? 0;
    s.unread = r.unread ?? 0;
    s.suppressed = r.suppressed ?? 0;
    s.pendingAi = r.pending_ai ?? 0;
    s.pendingNotify = r.pending_notify ?? 0;
    s.lastHitAt = r.last_hit;
  }
  for (const r of recent) {
    const s = out.get(r.monitor_id);
    if (!s) continue;
    const k = dayKey(new Date(r.matched_at), timezone);
    const idx = days.indexOf(k);
    if (idx >= 0) s.daily[idx] = (s.daily[idx] ?? 0) + 1;
    if (k === today) s.today += 1;
  }
  return out;
}

type TaskRow = {
  id: number;
  monitor_id: number;
  provider: string;
  query: string;
  interval_sec: number;
  next_run_at: string;
  last_run_at: string | null;
  last_status: string | null;
  last_error: string | null;
  last_fetched: number;
  last_new: number;
  last_hits: number;
  fail_streak: number;
};

export function tasksFor(ids: number[], labelOf: (provider: string) => string): Map<number, TaskView[]> {
  const out = new Map<number, TaskView[]>();
  if (!ids.length) return out;
  const rows = all<TaskRow>(
    `SELECT id, monitor_id, provider, query, interval_sec, next_run_at, last_run_at, last_status, last_error,
            last_fetched, last_new, last_hits, fail_streak
       FROM monitor_tasks WHERE monitor_id IN (${ids.map(() => "?").join(",")}) ORDER BY provider, query`,
    ...ids,
  );
  for (const r of rows) {
    const list = out.get(r.monitor_id) ?? [];
    list.push({
      id: r.id,
      provider: r.provider,
      providerLabel: labelOf(r.provider),
      query: r.query,
      intervalSec: r.interval_sec,
      nextRunAt: r.next_run_at,
      lastRunAt: r.last_run_at,
      lastStatus: r.last_status,
      lastError: r.last_error,
      lastFetched: r.last_fetched,
      lastNew: r.last_new,
      lastHits: r.last_hits,
      failStreak: r.fail_streak,
    });
    out.set(r.monitor_id, list);
  }
  return out;
}

export function toView(m: StoredMonitor, stats: MonitorStats | undefined, tasks: TaskView[] | undefined): MonitorView {
  const { webhookSecret, ...notify } = m.notify;
  return {
    id: m.id,
    ownerId: m.ownerId,
    name: m.name,
    description: m.description,
    enabled: m.enabled,
    rule: m.rule,
    sources: m.sources,
    search: m.search,
    ai: m.ai,
    notify: { ...notify, webhookSecret: "", hasWebhookSecret: Boolean(webhookSecret) },
    ruleVersion: m.ruleVersion,
    createdAt: m.createdAt,
    updatedAt: m.updatedAt,
    stats: stats ?? { total: 0, unread: 0, today: 0, suppressed: 0, pendingAi: 0, pendingNotify: 0, lastHitAt: null, daily: [0, 0, 0, 0, 0, 0, 0] },
    tasks: tasks ?? [],
  };
}
