/**
 * 简报的读写：行 → 视图、列表、最新一份、删除，以及开放接口和 Webhook 推送用的 JSON 格式。
 */
import { all, get, parseJson, run, type Param } from "../db.ts";
import { getBriefSchedule } from "../settings.ts";
import {
  BRIEF_PERIOD_TEXT,
  type BriefContent,
  type BriefPeriod,
  type BriefPushResult,
  type BriefScope,
  type BriefStatus,
  type BriefSummary,
  type BriefTrigger,
  type BriefView,
  type Paged,
} from "../../shared/types.ts";

export type BriefRow = {
  id: number;
  scope: string;
  project_id: number | null;
  period: string;
  end_day: string;
  window_start: string;
  window_end: string;
  title: string;
  status: string;
  trigger: string;
  auto_push: number;
  content: string | null;
  markdown: string;
  text: string;
  ai_model: string | null;
  error: string | null;
  push_log: string;
  created_at: string;
  finished_at: string | null;
  project_name: string | null;
};

export const SELECT_BRIEF = "SELECT b.*, p.name AS project_name FROM briefs b LEFT JOIN projects p ON p.id = b.project_id";

function base(r: BriefRow): Omit<BriefView, "content" | "markdown" | "text"> {
  const period: BriefPeriod = r.period === "weekly" ? "weekly" : "daily";
  const dayEnd = Date.parse(`${r.end_day}T00:00:00+08:00`) + 86_400_000;
  return {
    id: r.id,
    scope: (r.scope === "project" ? "project" : "all") as BriefScope,
    projectId: r.project_id,
    projectName: r.project_name,
    period,
    endDay: r.end_day,
    windowStart: r.window_start,
    windowEnd: r.window_end,
    partial: Date.parse(r.window_end) < dayEnd,
    title: r.title,
    status: (["generating", "ready", "failed"].includes(r.status) ? r.status : "failed") as BriefStatus,
    trigger: (["manual", "schedule", "api"].includes(r.trigger) ? r.trigger : "manual") as BriefTrigger,
    createdAt: r.created_at,
    finishedAt: r.finished_at,
    error: r.error,
    aiModel: r.ai_model,
    pushLog: parseJson<BriefPushResult[]>(r.push_log, []),
  };
}

export function toBriefView(r: BriefRow): BriefView {
  return { ...base(r), content: parseJson<BriefContent | null>(r.content, null), markdown: r.markdown, text: r.text };
}

function toSummary(r: BriefRow): BriefSummary {
  const c = parseJson<BriefContent | null>(r.content, null);
  return { ...base(r), headline: c?.headline ?? null, current: c?.current ?? null, previous: c?.previous ?? null };
}

export function getBriefRow(id: number): BriefRow | undefined {
  return get<BriefRow>(`${SELECT_BRIEF} WHERE b.id = ?`, id);
}

export function getBrief(id: number): BriefView | null {
  const r = getBriefRow(id);
  return r ? toBriefView(r) : null;
}

export type BriefFilter = {
  scope?: BriefScope;
  projectId?: number | null;
  /** 开放接口密钥限定了项目时：只能看到这些项目的简报，看不到汇总简报 */
  projectIds?: number[] | null;
  period?: BriefPeriod;
  status?: BriefStatus;
};

function where(f: BriefFilter): { sql: string; params: Param[] } {
  const clauses: string[] = [];
  const params: Param[] = [];
  if (f.projectId) {
    clauses.push("b.scope = 'project' AND b.project_id = ?");
    params.push(f.projectId);
  } else if (f.scope) {
    clauses.push("b.scope = ?");
    params.push(f.scope);
  }
  if (f.projectIds) {
    if (!f.projectIds.length) clauses.push("0");
    else {
      clauses.push(`b.scope = 'project' AND b.project_id IN (${f.projectIds.map(() => "?").join(",")})`);
      params.push(...f.projectIds);
    }
  }
  if (f.period) {
    clauses.push("b.period = ?");
    params.push(f.period);
  }
  if (f.status) {
    clauses.push("b.status = ?");
    params.push(f.status);
  }
  return { sql: clauses.length ? `WHERE ${clauses.join(" AND ")}` : "", params };
}

export function listBriefs(f: BriefFilter, page = 1, pageSize = 20): Paged<BriefSummary> {
  const size = Math.min(Math.max(Math.round(pageSize) || 20, 1), 100);
  const p = Math.max(Math.round(page) || 1, 1);
  const w = where(f);
  const total = get<{ n: number }>(`SELECT COUNT(*) AS n FROM briefs b ${w.sql}`, ...w.params)?.n ?? 0;
  const rows = all<BriefRow>(`${SELECT_BRIEF} ${w.sql} ORDER BY b.id DESC LIMIT ? OFFSET ?`, ...w.params, size, (p - 1) * size);
  return { items: rows.map(toSummary), total, page: p, pageSize: size };
}

/** 最新一份已生成的简报（按统计日期，其次按生成先后） */
export function latestBrief(f: BriefFilter): BriefView | null {
  const w = where({ ...f, status: "ready" });
  const r = get<BriefRow>(`${SELECT_BRIEF} ${w.sql} ORDER BY b.end_day DESC, b.id DESC LIMIT 1`, ...w.params);
  return r ? toBriefView(r) : null;
}

export function deleteBrief(id: number): boolean {
  return run("DELETE FROM briefs WHERE id = ?", id).changes > 0;
}

/** 推送消息里「查看完整简报」的链接；没配系统访问地址时为 null */
export function briefLink(id: number): string | null {
  const base = getBriefSchedule().siteUrl;
  return base ? `${base}/#/briefs/${id}` : null;
}

/* ------------------------------------------------------------------ *
 * 开放接口 / Webhook 的 JSON
 * ------------------------------------------------------------------ */

export function toOpenBriefSummary(v: BriefSummary | BriefView) {
  const c = "content" in v ? v.content : null;
  const s = "headline" in v ? v : null;
  return {
    id: v.id,
    scope: v.scope,
    projectId: v.projectId,
    projectName: v.projectName,
    period: v.period,
    periodText: BRIEF_PERIOD_TEXT[v.period],
    title: v.title,
    status: v.status,
    trigger: v.trigger,
    endDay: v.endDay,
    windowStart: v.windowStart,
    windowEnd: v.windowEnd,
    partial: v.partial,
    createdAt: v.createdAt,
    finishedAt: v.finishedAt,
    error: v.error,
    headline: c?.headline ?? s?.headline ?? null,
    current: c?.current ?? s?.current ?? null,
    previous: c?.previous ?? s?.previous ?? null,
    url: briefLink(v.id),
  };
}

export function toOpenBrief(v: BriefView) {
  const c = v.content;
  return {
    ...toOpenBriefSummary(v),
    overview: c?.overview ?? null,
    compareText: c?.compareText ?? null,
    projects: c?.projects ?? [],
    events: c?.events ?? [],
    complaints: c?.complaints ?? [],
    suggestions: c?.suggestions ?? [],
    platforms: c?.platforms ?? [],
    daily: c?.daily ?? [],
    writer: c?.writer ?? null,
    aiModel: v.aiModel,
    aiNote: c?.aiError ?? null,
    markdown: v.markdown,
    text: v.text,
  };
}
