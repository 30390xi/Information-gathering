/**
 * 报告（日报 / 周报 / 月报 / 专报）的生成、存储与读取。
 *
 * 生成要统计、调大模型（几秒到一两分钟），所以先插一行「生成中」立即返回，再排队逐份生成。
 * 期号：生成时取「西藏专项设置」里的下一期期号并加一，也可以在生成时手动指定。
 * Word / Excel 在下载时由存好的内容渲染（Excel 的明细按当时的数据重新查询）。
 */
import { all, get, getSetting, nowIso, parseJson, run, setSetting } from "../db.ts";
import { beijingDay } from "../collect/projects.ts";
import { isPlatform, type Platform, type ReportContent, type ReportKind, type ReportParams, type ReportSummary, type ReportView, type BriefStatus } from "../../shared/types.ts";
import { DEFAULT_SPECIAL_MEDIA } from "../tibet/media.ts";
import { getTibetSettings, takeIssueNo } from "../tibet/settings.ts";
import { cnDay, composeReport, defaultRange, KIND_TITLE, rangeTextOf } from "./compose.ts";

type Row = {
  id: number;
  kind: string;
  title: string;
  issue_no: number;
  start_day: string;
  end_day: string;
  params: string;
  status: string;
  content: string | null;
  ai_model: string | null;
  error: string | null;
  created_at: string;
  finished_at: string | null;
};

const KINDS: ReportKind[] = ["daily", "weekly", "monthly", "special"];
const isKind = (v: unknown): v is ReportKind => typeof v === "string" && (KINDS as string[]).includes(v);
const isDay = (v: unknown): v is string => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00+08:00`));

function base(r: Row): Omit<ReportView, "content"> {
  return {
    id: r.id,
    kind: isKind(r.kind) ? r.kind : "daily",
    title: r.title,
    issueNo: r.issue_no,
    startDay: r.start_day,
    endDay: r.end_day,
    status: (["generating", "ready", "failed"].includes(r.status) ? r.status : "failed") as BriefStatus,
    error: r.error,
    createdAt: r.created_at,
    finishedAt: r.finished_at,
    aiModel: r.ai_model,
    params: parseJson<ReportParams>(r.params, { startDay: r.start_day, endDay: r.end_day, projectIds: null }),
  };
}

export function getReport(id: number): ReportView | null {
  const r = get<Row>("SELECT * FROM reports WHERE id = ?", id);
  return r ? { ...base(r), content: parseJson<ReportContent | null>(r.content, null) } : null;
}

export function listReports(kind: ReportKind | null, page = 1, pageSize = 20): { items: ReportSummary[]; total: number; page: number; pageSize: number } {
  const size = Math.min(Math.max(Math.round(pageSize) || 20, 1), 100);
  const p = Math.max(Math.round(page) || 1, 1);
  const where = kind ? "WHERE kind = ?" : "";
  const params = kind ? [kind] : [];
  const total = get<{ n: number }>(`SELECT COUNT(*) AS n FROM reports ${where}`, ...params)?.n ?? 0;
  const rows = all<Row & { counts: string | null }>(
    `SELECT id, kind, title, issue_no, start_day, end_day, params, status, NULL AS content, ai_model, error, created_at, finished_at, json_extract(content, '$.counts') AS counts
       FROM reports ${where} ORDER BY id DESC LIMIT ? OFFSET ?`,
    ...params,
    size,
    (p - 1) * size,
  );
  return { items: rows.map((r) => ({ ...base(r), counts: parseJson(r.counts, null) })), total, page: p, pageSize: size };
}

export function deleteReport(id: number): boolean {
  return run("DELETE FROM reports WHERE id = ?", id).changes > 0;
}

export type ReportRequest = { kind: ReportKind; params: ReportParams; issueNo: number | null };

/** 从请求体解析：kind、endDay（日报 / 周报 / 月报按它推算区间）或 startDay + endDay（专报），以及专报的媒体、平台等 */
export function parseReportRequest(raw: Record<string, unknown>, now = new Date()): ReportRequest {
  const kind = raw.kind ?? "daily";
  if (!isKind(kind)) throw new Error("kind 只能是 daily（日报）、weekly（周报）、monthly（月报）、special（专报）");
  const today = beijingDay(now);
  const yesterday = beijingDay(new Date(now.getTime() - 86_400_000));
  const endRaw = raw.endDay ?? raw.end_day ?? null;
  if (endRaw !== null && endRaw !== "" && !isDay(endRaw)) throw new Error("日期格式应为 YYYY-MM-DD");
  let endDay = (endRaw as string | null) || yesterday;
  if (endDay > today) endDay = today;
  let startDay: string;
  if (kind === "special") {
    const s = raw.startDay ?? raw.start_day;
    if (!isDay(s)) throw new Error("专报要填写开始日期（YYYY-MM-DD）");
    startDay = s;
  } else {
    ({ startDay, endDay } = defaultRange(kind, endDay));
    if (kind === "monthly" && endDay > today) endDay = today;
  }
  if (startDay > endDay) throw new Error("开始日期不能晚于结束日期");
  const ids = Array.isArray(raw.projectIds) ? raw.projectIds.map(Number).filter((n) => Number.isInteger(n) && n > 0) : null;
  const params: ReportParams = { startDay, endDay, projectIds: ids?.length ? ids : getTibetSettings().report.projectIds };
  if (kind === "special") {
    const media = Array.isArray(raw.media) ? raw.media.map(String).filter(Boolean).slice(0, 50) : DEFAULT_SPECIAL_MEDIA;
    params.media = media;
    params.platforms = Array.isArray(raw.platforms) ? (raw.platforms.filter(isPlatform) as Platform[]) : [];
    params.subject = typeof raw.subject === "string" && raw.subject.trim() ? raw.subject.trim().slice(0, 40) : "官方媒体发布西藏文旅";
    params.heavyOnly = raw.heavyOnly === true;
  }
  const topN = Number(raw.topN);
  if (Number.isFinite(topN) && topN > 0) params.topN = Math.min(Math.round(topN), 50);
  const issue = Number(raw.issueNo);
  return { kind, params, issueNo: Number.isInteger(issue) && issue > 0 ? issue : null };
}

function titleOf(kind: ReportKind, issueNo: number, startDay: string, endDay: string): string {
  return `西藏文旅舆情${KIND_TITLE[kind]}（第${issueNo}期）· ${kind === "daily" ? cnDay(endDay) : rangeTextOf(kind, startDay, endDay)}`;
}

export function createReport(req: ReportRequest, now = new Date()): ReportView {
  const issueNo = takeIssueNo(req.kind, req.issueNo);
  const r = run(
    "INSERT INTO reports (kind, title, issue_no, start_day, end_day, params, status, created_at) VALUES (?, ?, ?, ?, ?, ?, 'generating', ?)",
    req.kind, titleOf(req.kind, issueNo, req.params.startDay, req.params.endDay), issueNo, req.params.startDay, req.params.endDay, JSON.stringify(req.params), now.toISOString(),
  );
  void enqueue(r.lastInsertRowid);
  return getReport(r.lastInsertRowid)!;
}

export function regenerateReport(id: number): ReportView | null {
  const row = get<Row>("SELECT * FROM reports WHERE id = ?", id);
  if (!row) return null;
  if (row.status === "generating") throw new Error("正在生成，请稍候");
  run("UPDATE reports SET status = 'generating', error = NULL WHERE id = ?", id);
  void enqueue(id);
  return getReport(id);
}

let chain: Promise<void> = Promise.resolve();

function enqueue(id: number): Promise<void> {
  chain = chain.then(() => generate(id)).catch((err) => console.error(`[report] 报告 ${id} 生成出错:`, err instanceof Error ? err.message : err));
  return chain;
}

/** 测试用：等队列里的报告都生成完 */
export function reportQueueIdle(): Promise<void> {
  return chain;
}

async function generate(id: number): Promise<void> {
  const row = get<Row>("SELECT * FROM reports WHERE id = ?", id);
  if (!row || row.status !== "generating") return;
  try {
    const kind = isKind(row.kind) ? row.kind : "daily";
    const params = parseJson<ReportParams>(row.params, { startDay: row.start_day, endDay: row.end_day, projectIds: null });
    const issueDay = beijingDay(new Date(row.created_at));
    const { content, model } = await composeReport({ kind, params, issueNo: row.issue_no, issueDay });
    if (!get("SELECT 1 FROM reports WHERE id = ?", id)) return;
    run("UPDATE reports SET status = 'ready', content = ?, ai_model = ?, error = NULL, finished_at = ? WHERE id = ?", JSON.stringify(content), model, nowIso(), id);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`[report] 报告 ${id} 生成失败：${msg}`);
    run("UPDATE reports SET status = 'failed', error = ?, finished_at = ? WHERE id = ?", msg.slice(0, 300), nowIso(), id);
  }
}

/** 进程重启：没生成完的接着生成 */
export function recoverReports(): void {
  for (const r of all<{ id: number }>("SELECT id FROM reports WHERE status = 'generating' ORDER BY id")) void enqueue(r.id);
}

/* ------------------------------------------------------------------ *
 * 定时生成（调度器每 30 秒调用一次）
 * ------------------------------------------------------------------ */

function scheduledOnce(kind: ReportKind, endDay: string, now: Date): void {
  const marker = `report_last_${kind}`;
  if (getSetting<string>(marker, "") === endDay) return;
  setSetting(marker, endDay);
  if (get("SELECT 1 FROM reports WHERE kind = ? AND end_day = ? AND json_extract(params, '$.scheduled') = 1", kind, endDay)) return;
  try {
    const req = parseReportRequest({ kind, endDay }, now);
    createReport({ ...req, params: { ...req.params, scheduled: true } as ReportParams }, now);
  } catch (err) {
    console.error(`[report] 定时生成${kind}失败：`, err instanceof Error ? err.message : err);
  }
}

export function reportTick(now = new Date()): void {
  const sc = getTibetSettings().report.schedule;
  if (!sc.daily && !sc.weekly && !sc.monthly) return;
  const t = new Date(now.getTime() + 8 * 3_600_000);
  const today = t.toISOString().slice(0, 10);
  const minutes = t.getUTCHours() * 60 + t.getUTCMinutes();
  if (minutes < sc.hour * 60) return;
  const yesterday = beijingDay(new Date(now.getTime() - 86_400_000));
  if (sc.daily) scheduledOnce("daily", yesterday, now);
  if (sc.weekly && (t.getUTCDay() || 7) === sc.weekday) scheduledOnce("weekly", yesterday, now);
  if (sc.monthly && today.endsWith("-01")) scheduledOnce("monthly", yesterday, now);
}
