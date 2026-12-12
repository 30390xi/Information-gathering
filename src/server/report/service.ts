/**
 * 报告（日报 / 周报 / 月报 / 专报）的生成、存储与读取。
 *
 * 生成要统计、调大模型（几秒到一两分钟），所以先插一行「生成中」立即返回，再排队逐份生成。
 * 期号：生成时取「西藏专项设置」里的下一期期号并加一，也可以在生成时手动指定。
 * Word / Excel 在下载时由存好的内容渲染（Excel 的明细按当时的数据重新查询）。
 */
import { all, get, getSetting, nowIso, parseJson, run, setSetting } from "../db.ts";
import { beijingDay } from "../collect/projects.ts";
import {
  isPlatform,
  isRegion,
  type Platform,
  type Region,
  type ReportContent,
  type ReportKind,
  type ReportParams,
  type ReportRow,
  type ReportSection,
  type ReportSummary,
  type ReportView,
  type BriefStatus,
} from "../../shared/types.ts";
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

function base(r: Row): Omit<ReportView, "content" | "editedAt"> {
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
  if (!r) return null;
  const content = parseJson<ReportContent | null>(r.content, null);
  return { ...base(r), editedAt: content?.editedAt ?? null, content };
}

/** 报告列表的筛选：类型、状态、标题或期号里的关键词、统计区间和 [from, to] 有交集 */
export type ReportFilter = { kind?: ReportKind | null; status?: BriefStatus | null; q?: string | null; from?: string | null; to?: string | null };

export function listReports(filter: ReportFilter = {}, page = 1, pageSize = 20): { items: ReportSummary[]; total: number; page: number; pageSize: number } {
  const size = Math.min(Math.max(Math.round(pageSize) || 20, 1), 100);
  const p = Math.max(Math.round(page) || 1, 1);
  const clauses: string[] = [];
  const params: (string | number)[] = [];
  if (filter.kind) {
    clauses.push("kind = ?");
    params.push(filter.kind);
  }
  if (filter.status) {
    clauses.push("status = ?");
    params.push(filter.status);
  }
  const q = filter.q?.trim().slice(0, 60);
  if (q) {
    // 「第12期」「12」也能按期号找到
    const issue = /^第?\s*(\d{1,6})\s*期?$/.exec(q)?.[1];
    clauses.push(`(title LIKE ? ESCAPE '\\'${issue ? " OR issue_no = ?" : ""})`);
    params.push(`%${q.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`, ...(issue ? [Number(issue)] : []));
  }
  if (filter.from && isDay(filter.from)) {
    clauses.push("end_day >= ?");
    params.push(filter.from);
  }
  if (filter.to && isDay(filter.to)) {
    clauses.push("start_day <= ?");
    params.push(filter.to);
  }
  const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
  const total = get<{ n: number }>(`SELECT COUNT(*) AS n FROM reports ${where}`, ...params)?.n ?? 0;
  const rows = all<Row & { counts: string | null; edited_at: string | null }>(
    `SELECT id, kind, title, issue_no, start_day, end_day, params, status, NULL AS content, ai_model, error, created_at, finished_at,
            json_extract(content, '$.counts') AS counts, json_extract(content, '$.editedAt') AS edited_at
       FROM reports ${where} ORDER BY id DESC LIMIT ? OFFSET ?`,
    ...params,
    size,
    (p - 1) * size,
  );
  return { items: rows.map((r) => ({ ...base(r), editedAt: r.edited_at, counts: parseJson(r.counts, null) })), total, page: p, pageSize: size };
}

export function deleteReport(id: number): boolean {
  return run("DELETE FROM reports WHERE id = ?", id).changes > 0;
}

/** 批量删除（ids 由调用方用 cleanIds 校验过），返回删掉的份数（生成中的也能删：生成完发现报告没了就不写回） */
export function deleteReports(ids: number[]): number {
  if (!ids.length) return 0;
  return run(`DELETE FROM reports WHERE id IN (${ids.map(() => "?").join(",")})`, ...ids).changes;
}

/* ------------------------------------------------------------------ *
 * 手工修改：报告信息和各段文字；表格只能删条、改舆情概要（数字、原文链接来自系统，保证可核验）
 * ------------------------------------------------------------------ */

/** 报告还没生成好、正在生成：不能改（接口返回 409） */
export class ReportStateError extends Error {}

const LIMITS = { title: 120, org: 60, recipients: 300, heading: 120, para: 6000, summary: 600, topicName: 40, paras: 40, sections: 30, points: 30 };

function text(v: unknown, what: string, max: number, allowEmpty = true): string {
  if (typeof v !== "string") throw new Error(`「${what}」要填文字`);
  const s = v.replace(/\r\n?/g, "\n").trim();
  if (!s && !allowEmpty) throw new Error(`「${what}」不能为空`);
  if (s.length > max) throw new Error(`「${what}」最多 ${max} 字（现在 ${s.length} 字）`);
  return s;
}

function paragraphs(v: unknown, what: string): string[] {
  if (!Array.isArray(v)) throw new Error(`「${what}」格式不对`);
  const out = v.map((x, i) => text(x, `${what}第 ${i + 1} 段`, LIMITS.para)).filter(Boolean);
  if (out.length > LIMITS.paras) throw new Error(`「${what}」最多 ${LIMITS.paras} 段`);
  return out;
}

function sections(v: unknown, what: string): ReportSection[] {
  if (!Array.isArray(v)) throw new Error(`「${what}」格式不对`);
  const out: ReportSection[] = [];
  v.forEach((x, i) => {
    const o = x && typeof x === "object" ? (x as Record<string, unknown>) : {};
    const heading = text(o.heading ?? "", `${what}第 ${i + 1} 节的标题`, LIMITS.heading);
    const body = text(o.body ?? "", `${what}第 ${i + 1} 节的正文`, LIMITS.para);
    if (heading || body) out.push({ heading, body });
  });
  if (out.length > LIMITS.sections) throw new Error(`「${what}」最多 ${LIMITS.sections} 节`);
  return out;
}

/** 表格：按传入顺序保留已有的条目（只认报告里本来就有的 mentionId），改舆情概要；没传的删掉 */
function keepRows(v: unknown, current: ReportRow[], what: string): ReportRow[] {
  if (!Array.isArray(v)) throw new Error(`「${what}」格式不对`);
  const byId = new Map(current.map((r) => [r.mentionId, r]));
  const seen = new Set<number>();
  const out: ReportRow[] = [];
  for (const x of v) {
    const o = x && typeof x === "object" ? (x as Record<string, unknown>) : {};
    const id = Number(o.mentionId);
    if (seen.has(id)) continue;
    const row = byId.get(id);
    if (!row) throw new Error(`「${what}」里有一条不是这份报告原有的内容：表格只能删除条目、修改舆情概要，不能新增`);
    seen.add(id);
    out.push({ ...row, summary: o.summary === undefined ? row.summary : text(o.summary, `${what}「${row.title.slice(0, 20)}」的舆情概要`, LIMITS.summary) });
  }
  return out;
}

export function updateReport(id: number, patch: Record<string, unknown>): ReportView | null {
  const row = get<Row>("SELECT * FROM reports WHERE id = ?", id);
  if (!row) return null;
  if (row.status === "generating") throw new ReportStateError("报告正在生成，生成完再改");
  const c = parseJson<ReportContent | null>(row.content, null);
  if (row.status !== "ready" || !c) throw new ReportStateError("报告没有生成成功，没有可改的内容；可以先重新生成");
  const kind = isKind(row.kind) ? row.kind : "daily";
  const has = (k: string) => patch[k] !== undefined;

  let issueNo = row.issue_no;
  if (has("issueNo")) {
    const n = Number(patch.issueNo);
    if (!Number.isInteger(n) || n < 1 || n > 999_999) throw new Error("期号要填正整数");
    issueNo = n;
  }
  // 标题没改（没传，或者表单整份提交时原样传回）且原来是自动生成的：跟着期号改；自己起的标题不动
  let title = has("title") ? text(patch.title, "标题", LIMITS.title, false) : row.title;
  if (title === row.title && issueNo !== row.issue_no && row.title === titleOf(kind, row.issue_no, row.start_day, row.end_day)) {
    title = titleOf(kind, issueNo, row.start_day, row.end_day);
  }
  c.issueNo = issueNo;
  if (has("org")) c.org = text(patch.org, "编发单位", LIMITS.org, false);
  if (has("recipients")) c.recipients = text(patch.recipients, "报送", LIMITS.recipients);
  if (has("issueDay")) {
    if (!isDay(patch.issueDay)) throw new Error("印发日期格式应为 YYYY-MM-DD");
    c.issueDay = patch.issueDay;
  }
  if (has("lead")) c.lead = text(patch.lead, "导语", LIMITS.para);
  if (has("overview")) c.overview = paragraphs(patch.overview, kind === "special" ? "总体态势" : "导语后的概述");
  if (has("analysis")) c.analysis = sections(patch.analysis, kind === "monthly" ? "负面舆情归类分析" : "重点舆情问题分析");
  if (has("risks")) c.risks = sections(patch.risks, "风险研判");
  if (has("suggestions")) c.suggestions = sections(patch.suggestions, "工作建议");
  if (has("features")) c.features = paragraphs(patch.features, "传播特征研判");
  if (has("regionHotspots")) {
    if (!Array.isArray(patch.regionHotspots)) throw new Error("「分区域负面舆情热点」格式不对");
    const seen = new Set<Region>();
    c.regionHotspots = patch.regionHotspots.flatMap((x) => {
      const o = x && typeof x === "object" ? (x as Record<string, unknown>) : {};
      if (!isRegion(o.region) || seen.has(o.region)) return [];
      seen.add(o.region);
      const points = paragraphs(o.points ?? [], `${o.region}的热点`).slice(0, LIMITS.points);
      return points.length ? [{ region: o.region, points }] : [];
    });
  }
  if (has("topic") && c.topic) {
    const t = patch.topic && typeof patch.topic === "object" ? (patch.topic as Record<string, unknown>) : {};
    if (t.name !== undefined) c.topic.name = text(t.name, "专题名称", LIMITS.topicName, false);
    if (t.text !== undefined) c.topic.text = text(t.text, "专题内容", LIMITS.para);
    if (t.rows !== undefined) c.topic.rows = keepRows(t.rows, c.topic.rows, "专题表格");
  }
  if (has("negatives")) c.negatives = keepRows(patch.negatives, c.negatives, "负面舆情表格");
  if (has("positives")) c.positives = keepRows(patch.positives, c.positives, "正面舆情表格");
  if (has("notices")) c.notices = keepRows(patch.notices, c.notices, "政务舆情表格");
  c.editedAt = nowIso();
  run("UPDATE reports SET title = ?, issue_no = ?, content = ? WHERE id = ?", title, issueNo, JSON.stringify(c), id);
  return getReport(id);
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
