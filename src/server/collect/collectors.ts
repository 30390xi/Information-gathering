/**
 * 本机采集器登记：每台运行采集器的电脑一条（采集器自己生成本机编号，随请求带上）。
 * 取任务、心跳、测试连接都算「来过」；心跳另外带上各平台的登录状态和采集器的运行状态。
 * 新版采集器每 10 分钟一次心跳，离线能在半小时内发现；旧版脚本没有编号也没有心跳（约 5 小时取一次任务），记在 'legacy' 上。
 */
import { all, get, nowIso, parseJson, run } from "../db.ts";
import { COLLECTOR_SITES, isCollectorSite, type CollectorSite, type CollectorSiteStatus, type CollectorView } from "../../shared/types.ts";

/** 旧版采集器脚本（没有本机编号）都记在这一条上 */
export const LEGACY_ID = "legacy";
/** 旧版采集器没有心跳，约 5 小时取一次任务：超过这么久没连接才算离线 */
export const LEGACY_OFFLINE_HOURS = 12;

type DbCollector = {
  id: string;
  name: string;
  os: string;
  version: string;
  kind: string;
  ip: string;
  key_id: number | null;
  sites: string | null;
  site_status: string;
  interval_minutes: number | null;
  heartbeat_at: string | null;
  state: string;
  first_seen_at: string;
  last_seen_at: string;
};

/** 采集器来访时带的信息（都可能没有：旧版脚本什么都不带） */
export type CollectorContact = {
  id?: unknown;
  name?: unknown;
  os?: unknown;
  version?: unknown;
  kind?: unknown;
  /** 这台电脑负责的平台：数组或逗号分隔；没传 = 不改 */
  sites?: unknown;
  ip?: string;
  keyId?: number | null;
};

export function cleanCollectorId(v: unknown): string {
  const s = typeof v === "string" ? v.trim() : "";
  return /^[\w-]{8,64}$/.test(s) && s !== LEGACY_ID ? s : LEGACY_ID;
}

/** 「douyin,xhs」或数组 → 认识的平台（固定顺序）；undefined / null 表示没传 */
export function cleanCollectorSites(v: unknown): CollectorSite[] | undefined {
  if (v === undefined || v === null) return undefined;
  const list = Array.isArray(v) ? v : String(v).split(/[\s,]+/);
  const set = new Set(list.filter(isCollectorSite));
  return COLLECTOR_SITES.filter((s) => set.has(s));
}

const text = (v: unknown, max: number) => (typeof v === "string" ? v.trim().slice(0, max) : "");

/** 采集器来过一次（取任务、心跳、测试连接、推送）；第一次来就登记 */
export function touchCollector(c: CollectorContact, now = nowIso()): string {
  const id = cleanCollectorId(c.id);
  const name = text(c.name, 40);
  const sites = cleanCollectorSites(c.sites);
  // 取不到对方地址时（clientIp 返回 unknown）不记，也不拿它判断是不是同一台电脑
  const ip = c.ip && c.ip !== "unknown" ? c.ip.slice(0, 64) : "";
  if (!get("SELECT 1 FROM collectors WHERE id = ?", id)) {
    // 同一台电脑从旧版脚本升级、或者换了本机编号（删了数据目录）：同一个 IP 上旧版的那条、以及同名且已经 15 分钟没联系的那条删掉，
    // 免得一直报离线。还在联系的同名采集器不删（同一台电脑上真开了两个时，不会你删我、我删你）
    const quiet = new Date(Date.parse(now) - 15 * 60_000).toISOString();
    if (id !== LEGACY_ID && ip) {
      run("DELETE FROM collectors WHERE ip = ? AND (id = ? OR (name <> '' AND name = ? AND MAX(last_seen_at, COALESCE(heartbeat_at, '')) < ?))", ip, LEGACY_ID, name, quiet);
    }
    run("INSERT INTO collectors (id, first_seen_at, last_seen_at) VALUES (?, ?, ?)", id, now, now);
  }
  run(
    `UPDATE collectors SET
       name = CASE WHEN ? <> '' THEN ? ELSE name END,
       os = CASE WHEN ? <> '' THEN ? ELSE os END,
       version = CASE WHEN ? <> '' THEN ? ELSE version END,
       kind = CASE WHEN ? <> '' THEN ? ELSE kind END,
       ip = CASE WHEN ? <> '' THEN ? ELSE ip END,
       key_id = COALESCE(?, key_id),
       sites = CASE WHEN ? THEN ? ELSE sites END,
       last_seen_at = ?
     WHERE id = ?`,
    name, name,
    text(c.os, 12), text(c.os, 12),
    text(c.version, 20), text(c.version, 20),
    text(c.kind, 8), text(c.kind, 8),
    ip, ip,
    c.keyId ?? null,
    sites !== undefined ? 1 : 0, sites !== undefined ? JSON.stringify(sites) : null,
    now,
    id,
  );
  return id;
}

/**
 * 心跳：body 是采集器发来的 { collectorId, name, version, os, kind, enabledSites, intervalMinutes, sites: {平台: {ok, error, at}}, running, paused, nextRunAt }。
 * 旧版采集器只带 intervalMinutes 和 sites。
 */
export function recordCollectorHeartbeat(body: Record<string, unknown>, meta: { ip?: string; keyId?: number | null; headerId?: string } = {}): CollectorView {
  const now = nowIso();
  const id = touchCollector(
      { id: body.collectorId ?? meta.headerId, name: body.name, os: body.os, version: body.version, kind: body.kind, sites: body.enabledSites, ip: meta.ip, keyId: meta.keyId },
    now,
  );
  const prev = get<DbCollector>("SELECT * FROM collectors WHERE id = ?", id)!;
  const sites: Record<string, CollectorSiteStatus> = parseJson(prev.site_status, {});
  if (body.sites && typeof body.sites === "object") {
    for (const [site, v] of Object.entries(body.sites as Record<string, unknown>)) {
      if (!/^[a-z]{2,12}$/.test(site) || !v || typeof v !== "object") continue;
      const o = v as Record<string, unknown>;
      sites[site] = {
        ok: o.ok !== false,
        error: typeof o.error === "string" && o.error ? o.error.slice(0, 120) : null,
        at: typeof o.at === "string" && !Number.isNaN(Date.parse(o.at)) ? new Date(o.at).toISOString() : now,
      };
    }
  }
  const minutes = Number(body.intervalMinutes);
  const nextRunAt = typeof body.nextRunAt === "string" && !Number.isNaN(Date.parse(body.nextRunAt)) ? new Date(body.nextRunAt).toISOString() : null;
  const state = { running: body.running === true, paused: body.paused === true, nextRunAt, intervalHours: Number(body.intervalHours) > 0 ? Math.min(Number(body.intervalHours), 168) : null };
  run(
    "UPDATE collectors SET heartbeat_at = ?, interval_minutes = ?, site_status = ?, state = ? WHERE id = ?",
    now,
    Number.isFinite(minutes) && minutes >= 1 && minutes <= 240 ? Math.round(minutes) : prev.interval_minutes ?? 10,
    JSON.stringify(sites),
    JSON.stringify(state),
    id,
  );
  return listCollectors().find((x) => x.id === id)!;
}

/** 多久没联系算离线（分钟）：有心跳的，心跳间隔的 3 倍、且不少于预警规则里的分钟数；旧版没有心跳，12 小时 */
export function offlineAfterMinutes(heartbeat: boolean, intervalMinutes: number | null, ruleMinutes = 30): number {
  return heartbeat ? Math.max(ruleMinutes, (intervalMinutes ?? 10) * 3) : LEGACY_OFFLINE_HOURS * 60;
}

function toView(r: DbCollector, ruleMinutes: number, nowMs: number, keyNames: Map<number, string>): CollectorView {
  const last = Math.max(Date.parse(r.last_seen_at), r.heartbeat_at ? Date.parse(r.heartbeat_at) : 0);
  const limit = offlineAfterMinutes(Boolean(r.heartbeat_at), r.interval_minutes, ruleMinutes);
  const state = parseJson<{ running?: boolean; paused?: boolean; nextRunAt?: string | null; intervalHours?: number | null }>(r.state, {});
  const sites = r.sites === null ? null : parseJson<string[]>(r.sites, []).filter(isCollectorSite);
  return {
    id: r.id,
    legacy: r.id === LEGACY_ID,
    name: r.name,
    os: r.os,
    version: r.version,
    kind: r.kind,
    ip: r.ip,
    keyName: r.key_id === null ? null : keyNames.get(r.key_id) ?? null,
    sites,
    siteStatus: parseJson(r.site_status, {}),
    heartbeatAt: r.heartbeat_at,
    intervalMinutes: r.interval_minutes,
    lastSeenAt: new Date(last).toISOString(),
    firstSeenAt: r.first_seen_at,
    online: nowMs - last <= limit * 60_000,
    offlineAfterMinutes: limit,
    running: state.running === true,
    paused: state.paused === true,
    nextRunAt: state.nextRunAt ?? null,
    intervalHours: state.intervalHours ?? null,
  };
}

/** 登记过的采集器，最近联系过的在前；ruleMinutes 是预警规则里「多久没心跳算离线」 */
export function listCollectors(ruleMinutes = 30, now = new Date()): CollectorView[] {
  const keyNames = new Map(all<{ id: number; name: string }>("SELECT id, name FROM api_keys").map((k) => [k.id, k.name]));
  return all<DbCollector>("SELECT * FROM collectors")
    .map((r) => toView(r, ruleMinutes, now.getTime(), keyNames))
    .sort((a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt) || a.id.localeCompare(b.id));
}

export function removeCollector(id: string): boolean {
  return run("DELETE FROM collectors WHERE id = ?", id).changes > 0;
}

export function collectorExists(id: string): boolean {
  return Boolean(get("SELECT 1 FROM collectors WHERE id = ?", id));
}

/** 最近一次有采集器联系的时间（任何一台） */
export function collectorLastSeen(): string | null {
  const r = get<{ t: string | null }>("SELECT MAX(MAX(last_seen_at, COALESCE(heartbeat_at, ''))) AS t FROM collectors");
  return r?.t || null;
}

/** 负责这个平台的采集器里，有没有 withinMs 之内联系过的（sites 为 NULL 的旧版脚本算负责全部平台） */
export function collectorSeenForSite(site: string, withinMs: number, now = Date.now()): boolean {
  const since = new Date(now - withinMs).toISOString();
  return all<{ sites: string | null }>("SELECT sites FROM collectors WHERE MAX(last_seen_at, COALESCE(heartbeat_at, '')) >= ?", since).some(
    (r) => r.sites === null || parseJson<string[]>(r.sites, []).includes(site),
  );
}

/** 「办公室电脑（Windows）」；旧版脚本叫「旧版采集器」 */
export function collectorLabel(c: Pick<CollectorView, "legacy" | "name">): string {
  return c.legacy ? "旧版采集器" : c.name || "未命名的采集器";
}
