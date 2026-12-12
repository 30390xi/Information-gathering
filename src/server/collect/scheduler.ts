/**
 * 定时任务：每 30 秒看一次哪些项目、订阅源到期了，到点的舆情简报（日报 / 周报）和实时预警也在这里触发；
 * 顺带推进正文抓取与 AI 研判队列；每天清理一次过期数据。
 */
import { all, getDb, nowIso, run } from "../db.ts";
import { getCollectSettings } from "../settings.ts";
import { kickAi, startAiWorker, stopAiWorker } from "../ai/sentiment.ts";
import { briefTick, recoverBriefs } from "../brief/service.ts";
import { evaluateAlerts } from "../alerts/engine.ts";
import { drainContentQueue } from "./content.ts";
import { rematchItem, runFeed, runProject, setRunnerHooks } from "./runner.ts";
import { runningFeeds, runningProjects, setSchedulerOn } from "./state.ts";
import { kickBackfills } from "./official.ts";
import { kickTagging, startTagWorker, stopTagWorker } from "../tibet/enrich.ts";
import { recoverReports, reportTick } from "../report/service.ts";

const MAX_PARALLEL_PROJECTS = 3;
const MAX_PARALLEL_FEEDS = 3;

let timer: NodeJS.Timeout | null = null;
let cleanupTimer: NodeJS.Timeout | null = null;

function onContentFetched(itemId: number): void {
  if (rematchItem(itemId)) kickAi();
}

function pumpContent(): void {
  void drainContentQueue(onContentFetched)
    .then((n) => {
      // 正文到了，等它的 AI 研判就可以开始了
      kickAi();
      if (n > 0) setTimeout(pumpContent, 1_000).unref?.();
    })
    .catch((err) => console.error("[content] 正文队列出错:", err instanceof Error ? err.message : err));
}

export function tick(now = new Date()): void {
  const iso = now.toISOString();
  const dueProjects = all<{ id: number }>(
    "SELECT id FROM projects WHERE enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= ? ORDER BY next_run_at LIMIT 10",
    iso,
  );
  for (const p of dueProjects) {
    if (runningProjects.size >= MAX_PARALLEL_PROJECTS) break;
    if (!runningProjects.has(p.id)) void runProject(p.id, "schedule");
  }
  const dueFeeds = all<{ id: string }>(
    `SELECT id FROM sources WHERE enabled = 1 AND type IN ('rss', 'html', 'json', 'paper', 'weibo_user')
        AND (next_run_at IS NULL OR next_run_at <= ?) ORDER BY next_run_at LIMIT 10`,
    iso,
  );
  for (const f of dueFeeds) {
    if (runningFeeds.size >= MAX_PARALLEL_FEEDS) break;
    if (!runningFeeds.has(f.id)) void runFeed(f.id, "schedule");
  }
  pumpContent();
  try {
    briefTick(now);
  } catch (err) {
    console.error("[brief] 定时简报出错:", err instanceof Error ? err.message : err);
  }
  try {
    reportTick(now);
  } catch (err) {
    console.error("[report] 定时报告出错:", err instanceof Error ? err.message : err);
  }
  // 实时预警：Cookie 失效、信息源连续失败、采集器离线
  void evaluateAlerts(now);
}

/** 过期数据清理：按设置的保留天数删舆情；没有被任何项目命中的内容只留 30 天（用于去重）。 */
export function cleanup(now = new Date()): { mentions: number; items: number; runs: number } {
  const { retentionDays } = getCollectSettings();
  let mentions = 0;
  if (retentionDays > 0) {
    const cut = new Date(now.getTime() - retentionDays * 86_400_000).toISOString();
    mentions = run("DELETE FROM mentions WHERE published_at < ? AND matched_at < ?", cut, cut).changes;
  }
  const orphanCut = new Date(now.getTime() - 30 * 86_400_000).toISOString();
  const items = run("DELETE FROM items WHERE first_seen_at < ? AND NOT EXISTS (SELECT 1 FROM mentions m WHERE m.item_id = items.id)", orphanCut).changes;
  const runCut = new Date(now.getTime() - 90 * 86_400_000).toISOString();
  const runs = run("DELETE FROM runs WHERE started_at < ?", runCut).changes;
  if (mentions || items || runs) console.log(`[cleanup] 删除舆情 ${mentions} 条、无命中内容 ${items} 条、采集记录 ${runs} 条`);
  // 让 SQLite 按需更新统计信息，数据量变化后查询规划器仍能选对索引
  getDb().exec("PRAGMA optimize");
  return { mentions, items, runs };
}

/** 进程重启：收口上次没跑完的记录，给没有排期的项目排期，没生成完的简报接着生成。 */
export function recoverState(): void {
  run("UPDATE runs SET status = 'failed', finished_at = ?, error = COALESCE(error, '进程重启中断') WHERE status = 'running'", nowIso());
  run("UPDATE projects SET next_run_at = ? WHERE enabled = 1 AND next_run_at IS NULL", nowIso());
  recoverBriefs();
  recoverReports();
  // 没跑完的补采任务接着跑；升级后已有内容的地市、媒体等标注在后台补上
  kickBackfills();
  kickTagging();
}

export function startScheduler(): void {
  if (timer) return;
  setSchedulerOn(true);
  setRunnerHooks({
    afterRun: () => {
      pumpContent();
      kickAi();
    },
  });
  startAiWorker();
  startTagWorker();
  timer = setInterval(() => tick(), 30_000);
  timer.unref?.();
  setTimeout(() => tick(), 3_000).unref?.();
  cleanupTimer = setInterval(() => cleanup(), 24 * 3_600_000);
  cleanupTimer.unref?.();
  setTimeout(() => cleanup(), 60_000).unref?.();
}

export function stopScheduler(): void {
  if (timer) clearInterval(timer);
  if (cleanupTimer) clearInterval(cleanupTimer);
  timer = null;
  cleanupTimer = null;
  stopAiWorker();
  stopTagWorker();
  setSchedulerOn(false);
}

/** 不开调度器（ENABLE_SCHEDULER=false）时，手动触发后仍要推进正文与 AI 队列 */
export function wireManualHooks(): void {
  setRunnerHooks({
    afterRun: () => {
      pumpContent();
      kickAi();
    },
  });
}
