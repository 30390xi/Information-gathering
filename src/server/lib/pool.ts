/**
 * 站点调度器：所有对外请求（项目搜索、订阅源、正文抓取）都经过同一个实例。
 *   - 同一站点（键）串行，两次请求之间至少隔 gapMs；
 *   - 全局最多 concurrency 个请求同时进行；
 *   - run() 返回任务结果，调用方可以直接 await。
 * 这样多个项目同时采集时，也不会把同一个站点并发打爆。
 */
export class HostScheduler {
  private tails = new Map<string, Promise<void>>();
  private lastAt = new Map<string, number>();
  private active = 0;
  private waiters: (() => void)[] = [];
  private concurrency: number;

  constructor(concurrency: number) {
    this.concurrency = Math.max(1, Math.floor(concurrency));
  }

  inFlight(): number {
    return this.active;
  }

  private async acquire(): Promise<void> {
    if (this.active < this.concurrency) {
      this.active += 1;
      return;
    }
    await new Promise<void>((resolve) => this.waiters.push(resolve));
    this.active += 1;
  }

  private release(): void {
    this.active -= 1;
    const next = this.waiters.shift();
    if (next) next();
  }

  async run<T>(key: string, gapMs: number, fn: () => Promise<T>): Promise<T> {
    const prev = this.tails.get(key) ?? Promise.resolve();
    let done!: () => void;
    const mine = new Promise<void>((resolve) => (done = resolve));
    const tail = prev.then(() => mine);
    this.tails.set(key, tail);
    await prev;
    try {
      const wait = (this.lastAt.get(key) ?? 0) + gapMs - Date.now();
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      await this.acquire();
      try {
        return await fn();
      } finally {
        this.release();
        this.lastAt.set(key, Date.now());
        if (this.lastAt.size > 5000) this.lastAt.clear();
      }
    } finally {
      done();
      // 队尾就是自己：没有后续任务了，清掉键，避免 Map 无限增长
      if (this.tails.get(key) === tail) this.tails.delete(key);
    }
  }
}

/**
 * 最多 concurrency 个任务同时跑，哪个跑完了就接着开始下一个（不是一波一波地等）。
 * 有任务返回 false 就不再开始新任务，已经开始的照常跑完，最后返回 false。
 * 有任务抛错也不再开始新任务，等其它在跑的都结束了再抛出第一个错误：调用方在 finally 里放开占用标记时，不会还有任务在跑。
 */
export async function runPool<T>(items: readonly T[], concurrency: number, task: (item: T) => Promise<boolean>): Promise<boolean> {
  let next = 0;
  let stop = false;
  const lane = async () => {
    while (!stop && next < items.length) {
      const item = items[next++]!;
      let ok = false;
      try {
        ok = await task(item);
      } finally {
        if (!ok) stop = true;
      }
    }
  };
  const lanes = Math.min(Math.max(1, Math.floor(concurrency) || 1), items.length);
  const results = await Promise.allSettled(Array.from({ length: lanes }, lane));
  const crashed = results.find((r): r is PromiseRejectedResult => r.status === "rejected");
  if (crashed) throw crashed.reason;
  return !stop;
}

/** 失败退避：间隔 × 2^连续失败次数，封顶「间隔 + 6 小时」，叠加 ±10% 抖动避免扎堆。 */
export function backoffDelayMs(intervalMs: number, failStreak: number, jitter = Math.random()): number {
  const factor = 2 ** Math.min(Math.max(failStreak, 0), 6);
  const delay = Math.min(intervalMs * factor, intervalMs + 6 * 3_600_000);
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
