/**
 * 展示模式（会议投屏、办公室副屏常驻）的数据：一次返回各项目近 N 天的口碑波形、今日声量与情感、
 * 近 7 天状态和最新负面动态。页面每 1–5 分钟取一次，所以只做几次走索引的聚合查询。
 */
import { all } from "./db.ts";
import { DAY_SQL, LABEL_SQL, lastDays, listProjects, weekStatsByProject } from "./collect/projects.ts";
import { runningProjects } from "./collect/state.ts";
import { listMentions } from "./queries.ts";
import { DISPLAY_DAYS, type DailyBucket, type DisplayResponse } from "../shared/types.ts";

/** 服务启动时间：展示页发现它变了（升级或重启）就整页刷新 */
const STARTED_AT = new Date().toISOString();
const NEGATIVE_LIMIT = 30;

export function displayBoard(opts: { days?: number; projectIds?: number[] | null } = {}, now = new Date()): DisplayResponse {
  const days = (DISPLAY_DAYS as readonly number[]).includes(opts.days ?? 0) ? opts.days! : 14;
  const wanted = opts.projectIds?.length ? new Set(opts.projectIds) : null;
  const projects = listProjects().filter((p) => p.enabled && (!wanted || wanted.has(p.id)));
  const keys = lastDays(days, now);
  const today = keys[keys.length - 1]!;
  const ids = new Set(projects.map((p) => p.id));

  const daily = new Map<number, Map<string, DailyBucket>>();
  const todayHigh = new Map<number, number>();
  for (const p of projects) daily.set(p.id, new Map(keys.map((k) => [k, { day: k, positive: 0, neutral: 0, negative: 0, pending: 0 }])));
  if (projects.length) {
    const since = new Date(Date.parse(`${keys[0]}T00:00:00+08:00`)).toISOString();
    for (const r of all<{ project_id: number; day: string; label: string; n: number; high: number }>(
      `SELECT m.project_id, ${DAY_SQL("m.published_at")} AS day, ${LABEL_SQL} AS label, COUNT(*) AS n,
              SUM(CASE WHEN m.risk = 'high' THEN 1 ELSE 0 END) AS high
         FROM mentions m WHERE m.published_at >= ? AND m.deleted_at IS NULL AND ${LABEL_SQL} != 'irrelevant'
        GROUP BY m.project_id, day, label`,
      since,
    )) {
      const b = daily.get(r.project_id)?.get(r.day);
      if (!b) continue;
      if (r.label === "positive" || r.label === "neutral" || r.label === "negative" || r.label === "pending") b[r.label] += r.n;
      if (r.day === today) todayHigh.set(r.project_id, (todayHigh.get(r.project_id) ?? 0) + r.high);
    }
  }

  const week = weekStatsByProject(now);
  return {
    generatedAt: now.toISOString(),
    startedAt: STARTED_AT,
    days,
    today,
    projects: projects.map((p) => {
      const w = week.get(p.id);
      return {
        id: p.id,
        name: p.name,
        running: runningProjects.has(p.id),
        lastRunAt: p.lastRunAt,
        daily: [...daily.get(p.id)!.values()],
        todayHighRisk: todayHigh.get(p.id) ?? 0,
        week: { negative: w?.negative ?? 0, highRisk: w?.highRisk ?? 0 },
      };
    }),
    latestNegative: ids.size ? listMentions({ label: "negative", days: 7 }, { fold: true, projectIds: [...ids] }, 1, NEGATIVE_LIMIT).items : [],
  };
}

/** 「1,3,5」→ [1, 3, 5]；没给或格式不对时返回 null（表示全部项目） */
export function parseProjectIds(raw: string | undefined): number[] | null {
  if (!raw) return null;
  const ids = raw
    .split(",")
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isInteger(n) && n > 0);
  return ids.length ? [...new Set(ids)].slice(0, 200) : null;
}
