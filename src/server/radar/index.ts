/**
 * 信息雷达启动入口。
 *   initRadar()：总是执行 —— 接上「命中 → 唤醒 AI/通知」的回调，并把全文索引追平；
 *   startRadarWorkers()：只在 ENABLE_SCHEDULER 开启时执行 —— 主动搜索调度、AI 判定与通知投递。
 */
import { drainSearchIndex } from "./fts.ts";
import { onHitsInserted } from "./matcher.ts";
import { kickAi, startAiWorker } from "./ai.ts";
import { kickNotify, startNotifyWorker } from "./notify.ts";
import { startRadarScheduler } from "./scheduler.ts";

let workersStarted = false;
let indexTimer: NodeJS.Timeout | null = null;

export function initRadar(log: (m: string) => void = (m) => console.log(m)): void {
  onHitsInserted(() => {
    if (!workersStarted) return;
    kickAi();
    kickNotify();
  });
  drainSearchIndex(log);
  if (!indexTimer) {
    // 兜底：其它进程（CLI、本机回传）写入的条目也会被定期补进索引
    indexTimer = setInterval(() => drainSearchIndex(log), 60_000);
    indexTimer.unref?.();
  }
}

export function startRadarWorkers(): void {
  if (workersStarted) return;
  workersStarted = true;
  startRadarScheduler();
  startAiWorker(() => kickNotify());
  startNotifyWorker();
  // 重启前可能留有待判 / 待发的命中
  kickAi();
  kickNotify(3_000);
}
