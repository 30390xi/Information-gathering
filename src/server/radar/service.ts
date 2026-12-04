/**
 * 路由层用到的查询：命中时间线、总览、信息源列表。
 */
import { all, get, run } from "../db.ts";
import { aiReady, getAiSettings } from "../enrich/ai-settings.ts";
import { getUserPushConfig } from "../user-push.ts";
import { BUILTIN_SOURCE_IDS } from "../collectors/index.ts";
import type { HitView, RadarOverview, RadarSourceInfo } from "../../shared/radar-types.ts";
import { searchIndexStats } from "./fts.ts";
import { isSearchSource } from "./ingest.ts";
import { loadDocs, sourceNames, toItemBrief } from "./matcher.ts";
import { telegramReady } from "./monitors.ts";
import { radarSchedulerStats } from "./scheduler.ts";
import type { Owner } from "./store.ts";

export type HitFilter = "new" | "all" | "suppressed" | "dismissed" | "everything";

type HitRow = {
  id: number;
  monitor_id: number;
  monitor_name: string;
  item_id: number;
  matched_at: string;
  via: HitView["via"];
  terms: string;
  state: HitView["state"];
  ai_status: HitView["ai"]["status"];
  ai_score: number | null;
  ai_reason: string | null;
  notify_status: HitView["notify"]["status"];
  notified_at: string | null;
  notify_error: string | null;
  dup_count: number;
};

const STATE_SQL: Record<HitFilter, string> = {
  new: "h.state = 'new'",
  all: "h.state IN ('new','read')",
  suppressed: "h.state = 'suppressed'",
  dismissed: "h.state = 'dismissed'",
  everything: "1",
};

export function listHits(owner: Owner, opts: { monitorId?: number; filter: HitFilter; limit: number; before?: number | null }): {
  hits: (HitView & { monitorName: string })[];
  nextBefore: number | null;
} {
  const where = ["m.owner_id IS ?", "h.dup_of IS NULL", STATE_SQL[opts.filter] ?? STATE_SQL.all];
  const params: (string | number | null)[] = [owner];
  if (opts.monitorId) {
    where.push("h.monitor_id = ?");
    params.push(opts.monitorId);
  }
  if (opts.before) {
    where.push("h.id < ?");
    params.push(opts.before);
  }
  const limit = Math.min(Math.max(opts.limit, 1), 100);
  const rows = all<HitRow>(
    `SELECT h.id, h.monitor_id, m.name AS monitor_name, h.item_id, h.matched_at, h.via, h.terms, h.state, h.ai_status, h.ai_score, h.ai_reason,
            h.notify_status, h.notified_at, h.notify_error,
            (SELECT COUNT(*) FROM monitor_hits d WHERE d.dup_of = h.id) AS dup_count
       FROM monitor_hits h JOIN monitors m ON m.id = h.monitor_id
      WHERE ${where.join(" AND ")}
      ORDER BY h.id DESC LIMIT ?`,
    ...params,
    limit + 1,
  );
  const page = rows.slice(0, limit);
  const docs = new Map(loadDocs(page.map((r) => r.item_id)).map((d) => [d.id, d]));
  const names = sourceNames([...docs.values()].map((d) => d.sourceId));
  const hits = page.flatMap((r) => {
    const doc = docs.get(r.item_id);
    if (!doc) return [];
    let terms: string[] = [];
    try {
      terms = JSON.parse(r.terms) as string[];
    } catch {
      terms = [];
    }
    return [{
      id: r.id,
      monitorId: r.monitor_id,
      monitorName: r.monitor_name,
      matchedAt: r.matched_at,
      via: r.via,
      terms,
      state: r.state,
      dupCount: r.dup_count,
      ai: { status: r.ai_status, score: r.ai_score, reason: r.ai_reason },
      notify: { status: r.notify_status, notifiedAt: r.notified_at, error: r.notify_error },
      item: toItemBrief(doc, terms, names),
    }];
  });
  return { hits, nextBefore: rows.length > limit ? page[page.length - 1]!.id : null };
}

export function hitOwnedBy(hitId: number, owner: Owner): { id: number; monitor_id: number; state: string } | undefined {
  return get<{ id: number; monitor_id: number; state: string }>(
    "SELECT h.id, h.monitor_id, h.state FROM monitor_hits h JOIN monitors m ON m.id = h.monitor_id WHERE h.id = ? AND m.owner_id IS ?",
    hitId,
    owner,
  );
}

export function setHitState(hitId: number, state: "new" | "read" | "dismissed"): void {
  run("UPDATE monitor_hits SET state = ? WHERE id = ?", state, hitId);
  // 同一事件的折叠副本跟着主条目走
  run("UPDATE monitor_hits SET state = ? WHERE dup_of = ? AND state IN ('new','read')", state === "dismissed" ? "read" : state, hitId);
}

export function markAllRead(owner: Owner, monitorId?: number): number {
  const params: (string | number | null)[] = [owner];
  let extra = "";
  if (monitorId) {
    extra = " AND monitor_id = ?";
    params.push(monitorId);
  }
  return Number(
    run(`UPDATE monitor_hits SET state = 'read' WHERE state = 'new' AND monitor_id IN (SELECT id FROM monitors WHERE owner_id IS ?)${extra}`, ...params).changes,
  );
}

function startOfToday(): string {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d.toISOString();
}

export function overview(owner: Owner): RadarOverview {
  const m = get<{ n: number; enabled: number | null }>("SELECT COUNT(*) AS n, SUM(enabled) AS enabled FROM monitors WHERE owner_id IS ?", owner);
  const hits = get<{ today: number | null; unread: number | null; ai: number | null; notify: number | null }>(
    `SELECT SUM(CASE WHEN h.matched_at >= ? AND h.dup_of IS NULL AND h.state IN ('new','read') AND h.via != 'backfill' THEN 1 ELSE 0 END) AS today,
            SUM(CASE WHEN h.state = 'new' AND h.dup_of IS NULL THEN 1 ELSE 0 END) AS unread,
            SUM(CASE WHEN h.ai_status = 'pending' THEN 1 ELSE 0 END) AS ai,
            SUM(CASE WHEN h.notify_status IN ('pending','waiting') THEN 1 ELSE 0 END) AS notify
       FROM monitor_hits h JOIN monitors m ON m.id = h.monitor_id WHERE m.owner_id IS ?`,
    startOfToday(),
    owner,
  );
  const tasks = get<{ n: number; failing: number | null }>(
    "SELECT COUNT(*) AS n, SUM(CASE WHEN t.fail_streak > 0 THEN 1 ELSE 0 END) AS failing FROM monitor_tasks t JOIN monitors m ON m.id = t.monitor_id WHERE m.owner_id IS ?",
    owner,
  );
  let notifyReady = telegramReady();
  if (owner !== null) {
    const pc = getUserPushConfig(owner);
    notifyReady = pc.settings.deliverVia === "webhook" ? Boolean(pc.settings.webhookUrl) : pc.hasToken && Boolean(pc.chatId);
  }
  return {
    monitors: m?.n ?? 0,
    enabled: m?.enabled ?? 0,
    hitsToday: hits?.today ?? 0,
    unread: hits?.unread ?? 0,
    failingTasks: tasks?.failing ?? 0,
    tasks: tasks?.n ?? 0,
    pendingAi: hits?.ai ?? 0,
    pendingNotify: hits?.notify ?? 0,
    index: searchIndexStats(),
    aiReady: aiReady(getAiSettings()),
    telegramReady: notifyReady,
    scheduler: radarSchedulerStats(),
  };
}

type SourceRow = { id: string; name: string; kind: string; profile: string | null; enabled: number; interval_sec: number; last_run_at: string | null; last_status: string | null; last_error: string | null };

export function listSources(opts: { includeSearch: boolean; enabledOnly: boolean }): RadarSourceInfo[] {
  const rows = all<SourceRow>("SELECT id, name, kind, profile, enabled, interval_sec, last_run_at, last_status, last_error FROM sources ORDER BY id");
  const counts = new Map(all<{ source_id: string; n: number }>("SELECT source_id, COUNT(*) AS n FROM items GROUP BY source_id").map((r) => [r.source_id, r.n]));
  return rows
    .filter((r) => (opts.includeSearch || !isSearchSource(r.id)) && (!opts.enabledOnly || r.enabled === 1))
    .map((r) => ({
      id: r.id,
      name: r.name,
      kind: r.kind,
      profile: r.profile === "generic" ? "generic" : "freebie",
      enabled: r.enabled === 1,
      intervalSec: r.interval_sec,
      lastRunAt: r.last_run_at,
      lastStatus: r.last_status,
      lastError: r.last_error,
      items: counts.get(r.id) ?? 0,
      builtIn: BUILTIN_SOURCE_IDS.has(r.id),
      search: isSearchSource(r.id),
    }));
}

export { sourceNames };
