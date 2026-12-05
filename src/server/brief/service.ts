/**
 * 简报的生成：手动、定时、开放接口三种触发方式共用。
 *
 * 生成要调大模型（几秒到几十秒），所以先插一行「生成中」立即返回，再排队逐份生成（一次只生成一份）。
 * 定时生成：每天到点生成前一天的日报；每周到点生成截至前一天的 7 天周报。到点时如果这个区间里
 * 还有内容在等 AI 研判，最多再等 30 分钟，让数字更完整。生成后按各渠道的推送规则自动推送。
 */
import { all, get, getSetting, nowIso, run, setSetting } from "../db.ts";
import { aiReady, getAiSettings, getBriefSchedule } from "../settings.ts";
import { beijingDay, getProject, listProjects } from "../collect/projects.ts";
import type { BriefPeriod, BriefScope, BriefTrigger, BriefView } from "../../shared/types.ts";
import { composeBrief } from "./compose.ts";
import { renderChat, renderMarkdown, type BriefMeta } from "./markdown.ts";
import { beijingClock, briefTitle, briefWindow, isDay, shiftDay, type BriefWindow } from "./period.ts";
import { pushBrief } from "./push.ts";
import { briefLink, getBrief, getBriefRow } from "./store.ts";

export type BriefRequest = {
  scope: BriefScope;
  projectId: number | null;
  period: BriefPeriod;
  /** 统计的最后一天（北京时间）；不填为今天 */
  endDay?: string | null;
  trigger: BriefTrigger;
  /** 生成后按推送规则推送 */
  autoPush?: boolean;
};

/** 从请求体解析（管理后台与开放接口共用） */
export function parseBriefRequest(raw: Record<string, unknown>, trigger: BriefTrigger): BriefRequest {
  const period = raw.period ?? "daily";
  if (period !== "daily" && period !== "weekly") throw new Error("period 只能是 daily（日报）或 weekly（周报）");
  const projectId = Number(raw.projectId ?? raw.project_id ?? 0) || null;
  const endDay = raw.endDay ?? raw.end_day ?? raw.date ?? null;
  if (endDay !== null && endDay !== "" && !isDay(endDay)) throw new Error("日期格式应为 YYYY-MM-DD");
  return { scope: projectId ? "project" : "all", projectId, period, endDay: endDay ? String(endDay) : null, trigger, autoPush: raw.push === true };
}

export function createBrief(req: BriefRequest, now = new Date()): BriefView {
  const project = req.scope === "project" && req.projectId ? getProject(req.projectId) : null;
  if (req.scope === "project" && !project) throw new Error("项目不存在");
  if (req.scope === "all" && !listProjects().length) throw new Error("还没有监测项目，先新建一个项目");
  const today = beijingDay(now);
  const endDay = req.endDay || today;
  if (!isDay(endDay)) throw new Error("日期格式应为 YYYY-MM-DD");
  if (endDay > today) throw new Error("日期不能晚于今天");
  const w = briefWindow(req.period, endDay, now);
  const r = run(
    `INSERT INTO briefs (scope, project_id, period, end_day, window_start, window_end, title, status, trigger, auto_push, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'generating', ?, ?, ?)`,
    req.scope, project?.id ?? null, req.period, endDay, w.start, w.end, briefTitle(project?.name ?? null, req.period, endDay, w, now),
    req.trigger, req.autoPush ? 1 : 0, now.toISOString(),
  );
  void enqueue(r.lastInsertRowid);
  return getBrief(r.lastInsertRowid)!;
}

/** 重新生成：用最新的数据再算一遍（还没结束的区间会统计到现在）；不会再次自动推送 */
export function regenerateBrief(id: number): BriefView | null {
  const row = getBriefRow(id);
  if (!row) return null;
  if (row.status === "generating") throw new Error("正在生成，请稍候");
  run("UPDATE briefs SET status = 'generating', error = NULL, auto_push = 0 WHERE id = ?", id);
  void enqueue(id);
  return getBrief(id);
}

/* ------------------------------------------------------------------ *
 * 队列
 * ------------------------------------------------------------------ */

let chain: Promise<void> = Promise.resolve();
const inQueue = new Map<number, Promise<void>>();

function enqueue(id: number): Promise<void> {
  const job = chain
    .then(() => generate(id))
    .catch((err) => console.error(`[brief] 简报 ${id} 生成出错:`, err instanceof Error ? err.message : err))
    .finally(() => {
      if (inQueue.get(id) === job) inQueue.delete(id);
    });
  chain = job;
  inQueue.set(id, job);
  return job;
}

/** 等这份简报生成完（开放接口的 wait 参数用），超时就返回当前状态 */
export async function waitForBrief(id: number, timeoutMs: number): Promise<BriefView | null> {
  const job = inQueue.get(id);
  if (job) {
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([job, new Promise<void>((resolve) => (timer = setTimeout(resolve, timeoutMs)))]);
    clearTimeout(timer);
  }
  return getBrief(id);
}

/** 测试用：等队列里现有的任务都做完 */
export function briefQueueIdle(): Promise<void> {
  return chain;
}

async function generate(id: number): Promise<void> {
  const row = getBriefRow(id);
  if (!row || row.status !== "generating") return;
  try {
    const now = new Date();
    const scope: BriefScope = row.scope === "project" ? "project" : "all";
    const period: BriefPeriod = row.period === "weekly" ? "weekly" : "daily";
    const project = scope === "project" && row.project_id ? getProject(row.project_id) : null;
    if (scope === "project" && !project) throw new Error("项目已删除");
    const w: BriefWindow = briefWindow(period, row.end_day, now);
    const title = briefTitle(project?.name ?? null, period, row.end_day, w, now);
    const { content, model } = await composeBrief({ scope, project, period, w });
    // 生成期间被删掉了
    if (!getBriefRow(id)) return;
    const finishedAt = nowIso();
    const meta: BriefMeta = { id, title, scope, period, window: w, generatedAt: finishedAt, trigger: row.trigger as BriefTrigger, aiModel: model };
    run(
      `UPDATE briefs SET status = 'ready', title = ?, window_start = ?, window_end = ?, content = ?, markdown = ?, text = ?, ai_model = ?, error = NULL, finished_at = ?
        WHERE id = ?`,
      title, w.start, w.end, JSON.stringify(content), renderMarkdown(meta, content), renderChat(meta, content, { flavor: "plain", link: briefLink(id) }),
      model, finishedAt, id,
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`[brief] 简报 ${id} 生成失败：${msg}`);
    run("UPDATE briefs SET status = 'failed', error = ?, finished_at = ? WHERE id = ?", msg.slice(0, 300), nowIso(), id);
    return;
  }
  if (row.auto_push) {
    try {
      const results = await pushBrief(id, null);
      const failed = results.filter((r) => !r.ok);
      if (failed.length) console.error(`[brief] 简报 ${id} 有 ${failed.length} 个渠道推送失败：${failed.map((f) => `${f.channelName}（${f.error}）`).join("；")}`);
    } catch (err) {
      console.error(`[brief] 简报 ${id} 推送出错:`, err instanceof Error ? err.message : err);
    }
  }
}

/** 进程重启：上次没生成完的接着生成 */
export function recoverBriefs(): void {
  for (const r of all<{ id: number }>("SELECT id FROM briefs WHERE status = 'generating' ORDER BY id")) void enqueue(r.id);
}

/* ------------------------------------------------------------------ *
 * 定时生成
 * ------------------------------------------------------------------ */

const MAX_WAIT_FOR_AI_MIN = 30;

function pendingAiIn(w: BriefWindow): number {
  return get<{ n: number }>("SELECT COUNT(*) AS n FROM mentions WHERE deleted_at IS NULL AND ai_status = 'pending' AND published_at >= ? AND published_at < ?", w.start, w.end)?.n ?? 0;
}

function scheduleSlot(period: BriefPeriod, endDay: string, minutesLate: number, now: Date): void {
  const marker = `brief_last_${period}`;
  if (getSetting<string>(marker, "") === endDay) return;
  const s = getBriefSchedule();
  const projects = listProjects();
  if (!projects.length) return;
  const w = briefWindow(period, endDay, now);
  if (minutesLate < MAX_WAIT_FOR_AI_MIN && aiReady(getAiSettings()) && pendingAiIn(w) > 0) return;
  setSetting(marker, endDay);
  const targets: (number | null)[] = [];
  if (s.overview) targets.push(null);
  if (s.projects) for (const p of projects) if (p.enabled) targets.push(p.id);
  for (const projectId of targets) {
    // 同一时段已经定时生成过（例如手动改过记录、进程重启）就不再重复
    const exists = get(
      "SELECT 1 FROM briefs WHERE scope = ? AND project_id IS ? AND period = ? AND end_day = ? AND trigger = 'schedule'",
      projectId ? "project" : "all", projectId, period, endDay,
    );
    if (exists) continue;
    try {
      createBrief({ scope: projectId ? "project" : "all", projectId, period, endDay, trigger: "schedule", autoPush: true }, now);
    } catch (err) {
      console.error(`[brief] 定时生成失败：`, err instanceof Error ? err.message : err);
    }
  }
}

/** 调度器每 30 秒调用一次 */
export function briefTick(now = new Date()): void {
  const s = getBriefSchedule();
  if (!s.overview && !s.projects) return;
  const clock = beijingClock(now);
  const yesterday = shiftDay(clock.day, -1);
  if (s.daily.enabled && clock.minutes >= s.daily.hour * 60) scheduleSlot("daily", yesterday, clock.minutes - s.daily.hour * 60, now);
  if (s.weekly.enabled && clock.weekday === s.weekly.weekday && clock.minutes >= s.weekly.hour * 60) {
    scheduleSlot("weekly", yesterday, clock.minutes - s.weekly.hour * 60, now);
  }
}
