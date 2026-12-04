/**
 * 主动搜索调度：monitor_tasks 表里每一行是「某个监控任务 × 某个搜索源 × 某个搜索词」。
 *
 * - 到期时间（next_run_at）持久化在表里，进程重启后按原计划继续；
 * - 不同目标站并行（RADAR_CONCURRENCY），同一站点串行并按站点限速（如 GitHub 未登录每 7 秒一次）；
 * - 成功后按间隔 ±10% 抖动排下一次；失败按间隔 × 2^失败次数退避，封顶「间隔 + 6 小时」；
 * - 单次任务 60 秒超时，超时按失败处理。
 */
import { all, get, run } from "../db.ts";
import { config } from "../config.ts";
import { createHttp } from "../http.ts";
import { ensureSearchSource, persistGeneric } from "./ingest.ts";
import { matchSearchResults } from "./matcher.ts";
import { backoffDelayMs, KeyedPool } from "./pool.ts";
import { getRadarProvider, type RadarProvider } from "./providers.ts";

type DueTask = {
  id: number;
  monitor_id: number;
  owner_id: number | null;
  provider: string;
  query: string;
  interval_sec: number;
  fail_streak: number;
  baselined?: number;
};

export type TaskRunResult = { taskId: number; ok: boolean; fetched: number; inserted: number; hits: number; error: string | null; durationMs: number };

const TASK_TIMEOUT_MS = 60_000;
const SEARCH_LIMIT = 30;

let pool = new KeyedPool(config.radarConcurrency);
let timer: NodeJS.Timeout | null = null;
let lastTickAt: string | null = null;

function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  let t: NodeJS.Timeout;
  return Promise.race([
    p.finally(() => clearTimeout(t)),
    new Promise<never>((_, reject) => {
      t = setTimeout(() => reject(new Error(`${label} 超时（${Math.round(ms / 1000)} 秒）`)), ms);
    }),
  ]);
}

function jittered(intervalSec: number): number {
  return Math.round(intervalSec * 1000 * (0.9 + 0.2 * Math.random()));
}

function loadTask(id: number): DueTask | undefined {
  return get<DueTask>(
    `SELECT t.id, t.monitor_id, m.owner_id, t.provider, t.query, t.interval_sec, t.fail_streak, t.baselined
       FROM monitor_tasks t JOIN monitors m ON m.id = t.monitor_id WHERE t.id = ?`,
    id,
  );
}

/** 执行一个主动搜索任务（调度器与「立即运行」共用；也供测试直接调用）。 */
export async function runTask(taskId: number, opts: { provider?: RadarProvider } = {}): Promise<TaskRunResult> {
  const t0 = Date.now();
  const task = loadTask(taskId);
  if (!task) return { taskId, ok: false, fetched: 0, inserted: 0, hits: 0, error: "任务不存在", durationMs: 0 };
  const provider = opts.provider ?? getRadarProvider(task.provider);
  const finish = (r: Omit<TaskRunResult, "taskId" | "durationMs">): TaskRunResult => {
    const durationMs = Date.now() - t0;
    const streak = r.ok ? 0 : task.fail_streak + 1;
    const next = new Date(Date.now() + (r.ok ? jittered(task.interval_sec) : backoffDelayMs(task.interval_sec, streak))).toISOString();
    run(
      `UPDATE monitor_tasks SET last_run_at = ?, last_status = ?, last_error = ?, last_fetched = ?, last_new = ?, last_hits = ?,
         last_duration_ms = ?, fail_streak = ?, next_run_at = ?, baselined = CASE WHEN ? THEN 1 ELSE baselined END WHERE id = ?`,
      new Date(t0).toISOString(), r.ok ? "ok" : "failed", r.error, r.fetched, r.inserted, r.hits, durationMs, streak, next, r.ok ? 1 : 0, taskId,
    );
    return { taskId, durationMs, ...r };
  };
  if (!provider) return finish({ ok: false, fetched: 0, inserted: 0, hits: 0, error: `搜索源不存在或已停用：${task.provider}` });
  if (!provider.info.available) return finish({ ok: false, fetched: 0, inserted: 0, hits: 0, error: provider.info.reason ?? "搜索源当前不可用" });
  try {
    const http = createHttp({ proxy: config.httpsProxy || config.httpProxy, timeoutMs: Math.min(config.fetchTimeoutMs, 25_000), gapMs: 0 });
    const items = await withTimeout(
      provider.search({ query: task.query, limit: SEARCH_LIMIT, http, log: (m) => console.log(`[radar:${task.provider}] ${m}`) }),
      TASK_TIMEOUT_MS,
      provider.info.label,
    );
    const sourceId = ensureSearchSource(provider.info.id, provider.info.label);
    const saved = persistGeneric(sourceId, items);
    // 从未成功跑过的任务先建立基线：首批结果多是存量内容，只记录不推送，之后的新增才通知
    const hits = matchSearchResults(task.owner_id, task.monitor_id, saved.itemIds, { baseline: !task.baselined });
    return finish({ ok: true, fetched: items.length, inserted: saved.inserted, hits, error: null });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.warn(`[radar] 任务 #${taskId}（${task.provider}「${task.query}」）失败: ${message}`);
    return finish({ ok: false, fetched: 0, inserted: 0, hits: 0, error: message.slice(0, 300) });
  }
}

/** 选出到期任务交给并发池；池满或同站点在跑的留到下一轮。 */
export function tickRadarScheduler(now = new Date()): number {
  lastTickAt = now.toISOString();
  const due = all<DueTask>(
    `SELECT t.id, t.monitor_id, m.owner_id, t.provider, t.query, t.interval_sec, t.fail_streak
       FROM monitor_tasks t JOIN monitors m ON m.id = t.monitor_id
      WHERE m.enabled = 1 AND t.next_run_at <= ?
        AND (m.owner_id IS NULL OR m.owner_id IN (SELECT id FROM users WHERE disabled = 0))
      ORDER BY t.next_run_at LIMIT 1000`,
    now.toISOString(),
  );
  let started = 0;
  for (const task of due) {
    const key = `task:${task.id}`;
    if (pool.isBusy(key)) continue;
    const provider = getRadarProvider(task.provider);
    const hostKey = provider?.hostKey ?? task.provider;
    if (pool.tryRun(key, hostKey, provider?.hostGapMs ?? 3_000, () => runTask(task.id, provider ? { provider } : {}))) started += 1;
  }
  return started;
}

export function startRadarScheduler(tickMs = 5_000): void {
  if (timer) return;
  pool = new KeyedPool(config.radarConcurrency);
  // 上次进程退出时可能有任务刚好在跑，重启后它们的 next_run_at 仍在过去，会被立即补跑
  tickRadarScheduler();
  timer = setInterval(() => {
    try {
      tickRadarScheduler();
    } catch (err) {
      console.error("[radar] 调度异常:", err instanceof Error ? err.message : err);
    }
  }, tickMs);
  timer.unref?.();
  console.log(`[radar] 主动搜索调度已启动（并发 ${pool.capacity()}）`);
}

/** 有新任务或「立即运行」时催一下调度器；调度器没启动（ENABLE_SCHEDULER=false、测试）时什么也不做。 */
export function kickRadarScheduler(): void {
  if (!timer) return;
  setImmediate(() => {
    try {
      tickRadarScheduler();
    } catch (err) {
      console.error("[radar] 调度异常:", err instanceof Error ? err.message : err);
    }
  });
}

export function stopRadarScheduler(): void {
  if (timer) clearInterval(timer);
  timer = null;
}

export function radarSchedulerStats(): { running: boolean; inFlight: number; concurrency: number; lastTickAt: string | null } {
  return { running: Boolean(timer), inFlight: pool.inFlight(), concurrency: pool.capacity(), lastTickAt };
}

export async function radarSchedulerIdle(): Promise<void> {
  await pool.idle();
}
