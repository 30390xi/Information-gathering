/**
 * 按「键」串行的并发池：
 *   - 全局最多 concurrency 个任务同时跑；
 *   - 同一个键（通常是目标域名）同一时间只跑一个，结束后至少隔 gapMs 才放下一个；
 *   - 同一个任务 id 不会被重复调度。
 * 采集源调度和主动搜索调度都用它：不同站点并行，同一站点不会被并发打爆。
 */
export class KeyedPool {
  private running = new Set<string>();
  private busyKeys = new Set<string>();
  private nextAllowed = new Map<string, number>();
  private concurrency: number;

  constructor(concurrency: number) {
    this.concurrency = Math.max(1, Math.floor(concurrency));
  }

  inFlight(): number {
    return this.running.size;
  }

  capacity(): number {
    return this.concurrency;
  }

  isBusy(id: string): boolean {
    return this.running.has(id);
  }

  /** 能启动就启动并返回 true；满载、键忙或还在冷却期返回 false（下一轮再试）。 */
  tryRun(id: string, key: string, gapMs: number, fn: () => Promise<unknown>, now = Date.now()): boolean {
    if (this.running.has(id) || this.running.size >= this.concurrency) return false;
    if (this.busyKeys.has(key)) return false;
    if ((this.nextAllowed.get(key) ?? 0) > now) return false;
    this.running.add(id);
    this.busyKeys.add(key);
    void Promise.resolve()
      .then(fn)
      .catch((err) => console.error(`[pool] ${id} 失败:`, err instanceof Error ? err.message : err))
      .finally(() => {
        this.running.delete(id);
        this.busyKeys.delete(key);
        this.nextAllowed.set(key, Date.now() + Math.max(0, gapMs));
        if (this.nextAllowed.size > 2000) this.nextAllowed.clear();
      });
    return true;
  }

  /** 等所有在跑的任务结束（测试与优雅退出用）。 */
  async idle(timeoutMs = 30_000): Promise<void> {
    const until = Date.now() + timeoutMs;
    while (this.running.size && Date.now() < until) await new Promise((r) => setTimeout(r, 10));
  }
}

/** 失败退避：间隔 × 2^连续失败次数，封顶「间隔 + 6 小时」，再叠加 ±10% 抖动避免整点扎堆。 */
export function backoffDelayMs(intervalSec: number, failStreak: number, jitter = Math.random()): number {
  const base = intervalSec * 1000;
  const factor = 2 ** Math.min(Math.max(failStreak, 0), 6);
  const delay = Math.min(base * factor, base + 6 * 3_600_000);
  return Math.round(delay * (0.9 + 0.2 * jitter));
}

export function hostKeyOf(url: string | null | undefined, fallback: string): string {
  if (url) {
    try {
      return new URL(url).hostname.toLowerCase().replace(/^www\./, "");
    } catch {
      /* fallthrough */
    }
  }
  return fallback;
}
