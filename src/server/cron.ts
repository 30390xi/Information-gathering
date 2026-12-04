import { config } from "./config.ts";
import { all, get } from "./db.ts";
import { hasCookieConfiguredForSource } from "./cookie-store.ts";
import { runSource } from "./collectors/index.ts";
import { hostKeyOf, KeyedPool } from "./radar/pool.ts";

/** 极简 5 段 cron 匹配：分 时 日 月 周；支持 * , - /。 */
export function matchCron(expr: string, date: Date, utc = false): boolean {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) return false;
  const get = utc
    ? [date.getUTCMinutes(), date.getUTCHours(), date.getUTCDate(), date.getUTCMonth() + 1, date.getUTCDay()]
    : [date.getMinutes(), date.getHours(), date.getDate(), date.getMonth() + 1, date.getDay()];
  const ranges: [number, number][] = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 6]];
  return parts.every((part, i) => matchField(part, get[i]!, ranges[i]![0], ranges[i]![1]));
}

export function matchField(field: string, value: number, min: number, max: number): boolean {
  for (const chunk of field.split(",")) {
    const [rangePart, stepPart] = chunk.split("/");
    const step = stepPart ? Number(stepPart) : 1;
    if (!Number.isFinite(step) || step <= 0) return false;
    let start = min;
    let end = max;
    if (rangePart && rangePart !== "*") {
      const [a, b] = rangePart.split("-");
      start = Number(a);
      end = b === undefined ? (stepPart ? max : start) : Number(b);
    }
    if (!Number.isFinite(start) || !Number.isFinite(end)) return false;
    if (value < start || value > end) continue;
    if ((value - start) % step === 0) return true;
  }
  return false;
}


export function listDueSourceIds(): string[] {
  // 连续失败的源按 间隔 × 2^失败次数 退避（最多 16 倍，且最多比正常间隔多等 6 小时），恢复成功后立即回到正常节奏。
  // kind = 'search' 是主动搜索结果的落库源，由监控任务驱动，不在这里调度。
  const due = all<{ id: string; kind: string; interval_sec: number; last_run_at: string | null }>(
    `SELECT id, kind, interval_sec, last_run_at FROM sources
      WHERE enabled = 1 AND kind != 'search'
        AND (last_run_at IS NULL OR datetime(last_run_at,
              '+' || MIN(interval_sec * (1 << MIN(fail_streak, 4)), interval_sec + 21600) || ' seconds') <= datetime('now'))
      ORDER BY last_run_at IS NOT NULL, last_run_at ASC`,
  );
  const filter = config.enabledSources;
  return due
    .filter((s) => {
      if (filter.length && !filter.includes(s.id)) return false;
      if (s.kind === "ingest" && !hasCookieConfiguredForSource(s.id)) return false;
      return true;
    })
    .map((s) => s.id);
}

/** 采集源对应的「目标主机」：同一主机上的源串行跑，不同主机之间并行。 */
const hostKeyCache = new Map<string, { key: string; at: number }>();
export function sourceHostKey(sourceId: string): string {
  const cached = hostKeyCache.get(sourceId);
  if (cached && Date.now() - cached.at < 60_000) return cached.key;
  const row = get<{ kind: string; config: string }>("SELECT kind, config FROM sources WHERE id = ?", sourceId);
  let key = row?.kind ?? sourceId;
  try {
    const cfg = JSON.parse(row?.config ?? "{}") as { feeds?: { url?: string }[]; url?: string };
    const url = cfg.feeds?.[0]?.url ?? cfg.url;
    if (url) key = hostKeyOf(url, key);
  } catch {
    /* 配置损坏时按 kind 分组 */
  }
  hostKeyCache.set(sourceId, { key, at: Date.now() });
  return key;
}

let sourcePool: KeyedPool | null = null;
export function sourcePoolStats(): { inFlight: number; concurrency: number } {
  return { inFlight: sourcePool?.inFlight() ?? 0, concurrency: sourcePool?.capacity() ?? config.sourceConcurrency };
}

/**
 * 按每个源自己的 interval_sec 轮询，到点就跑：
 * - 不同主机的源并行（默认 3 个，SOURCE_CONCURRENCY 可调），一个慢源不再拖住所有源；
 * - 同一主机的源串行，并在两次之间留 SOURCE_GAP_MS，避免 Reddit 一类站点 429。
 */
export function startIntervalScheduler(task: {
  log?: (m: string) => void;
  tickMs?: number;
  concurrency?: number;
} = {}): void {
  const log = task.log ?? ((m: string) => console.log(m));
  const tickMs = task.tickMs ?? 30_000;
  const pool = new KeyedPool(task.concurrency ?? config.sourceConcurrency);
  sourcePool = pool;

  const tick = () => {
    try {
      for (const id of listDueSourceIds()) {
        if (pool.isBusy(id)) continue;
        pool.tryRun(id, sourceHostKey(id), config.sourceGapMs, async () => {
          try {
            await runSource(id);
          } catch (err) {
            log(`[cron] ${id} 失败: ${err instanceof Error ? err.message : String(err)}`);
          }
        });
      }
    } catch (err) {
      log(`[cron] 调度异常: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  tick();
  // 每 5 秒看一次空位：并行槽位一空出来就补上，不用等满一个 tick
  const timer = setInterval(tick, Math.min(tickMs, 5_000));
  timer.unref?.();
  intervalTimer = timer;
  log(`[cron] interval scheduler started (concurrency=${pool.capacity()})`);
}

let intervalTimer: NodeJS.Timeout | null = null;

export function stopIntervalScheduler(): void {
  if (intervalTimer) clearInterval(intervalTimer);
  intervalTimer = null;
}
let timer: NodeJS.Timeout | null = null;
let lastKey = "";

export function startScheduler(task: { collect: () => Promise<unknown>; daily: () => Promise<unknown>; log?: (m: string) => void }): void {
  if (timer) return;
  const log = task.log ?? ((m: string) => console.log(m));
  timer = setInterval(() => {
    const now = new Date();
    const key = now.toISOString().slice(0, 16);
    if (key === lastKey) return;
    lastKey = key;
    if (config.enableScheduler && matchCron(config.collectCron, now)) {
      log("[cron] 触发采集");
      task.collect().catch((e) => log(`[cron] 采集失败: ${String(e)}`));
    }
    if (config.enableScheduler && matchCron(config.dailyCron, now)) {
      log("[cron] 触发日报");
      task.daily().catch((e) => log(`[cron] 日报失败: ${String(e)}`));
    }
  }, 30_000);
  log(`[cron] scheduler started collect="${config.collectCron}" daily="${config.dailyCron}"`);
}

export function stopScheduler(): void {
  if (timer) clearInterval(timer);
  timer = null;
}
