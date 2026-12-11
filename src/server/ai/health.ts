/**
 * 模型的短时熔断：内存里记每套模型配置的连续失败次数。
 *
 * 连续失败 2 次进入冷却 5 分钟；密钥无效、余额不足、无权访问（HTTP 401 / 402 / 403）这类等着也不会好的，第一次就冷却 10 分钟。
 * 冷却期内调度时跳过它，直接用备用模型，研判队列不用每批都等它超时；期满后照常排在前面再试一次，
 * 成功就恢复，失败接着冷却。链上的模型全在冷却时，仍然试冷却最早到期的那个。重启后清零。
 */
import type { AiProfileHealth } from "../../shared/types.ts";

export const COOL_AFTER_FAILURES = 2;
export const COOL_MS = 5 * 60_000;
export const COOL_SEVERE_MS = 10 * 60_000;

type State = { failures: number; coolingUntil: number; lastError: string | null; lastErrorAt: number; lastOkAt: number };

const states = new Map<string, State>();

let clock: () => number = () => Date.now();
/** 测试用：换掉时钟，验证冷却到期后恢复 */
export function setAiClockForTest(fn: (() => number) | null): void {
  clock = fn ?? (() => Date.now());
}
export function aiNow(): number {
  return clock();
}

/** 测试用：清空全部状态 */
export function resetAiHealth(): void {
  states.clear();
}

export function isCooling(id: string, now = clock()): boolean {
  return (states.get(id)?.coolingUntil ?? 0) > now;
}

export function coolingUntil(id: string): number {
  return states.get(id)?.coolingUntil ?? 0;
}

/** 调用成功：连续失败清零、解除冷却。返回之前是不是在失败 / 冷却（用来打「恢复」日志） */
export function markOk(id: string): boolean {
  const s = states.get(id);
  states.set(id, { failures: 0, coolingUntil: 0, lastError: s?.lastError ?? null, lastErrorAt: s?.lastErrorAt ?? 0, lastOkAt: clock() });
  return Boolean(s && (s.failures > 0 || s.coolingUntil > 0));
}

/** 调用失败：累计连续失败，够条件就进入冷却；返回这次开始冷却的时长（毫秒，0 = 没有进入冷却） */
export function markFailed(id: string, error: string, severe: boolean): number {
  const now = clock();
  const s = states.get(id) ?? { failures: 0, coolingUntil: 0, lastError: null, lastErrorAt: 0, lastOkAt: 0 };
  const failures = s.failures + 1;
  const cool = severe ? COOL_SEVERE_MS : failures >= COOL_AFTER_FAILURES ? COOL_MS : 0;
  states.set(id, { ...s, failures, coolingUntil: cool ? now + cool : s.coolingUntil, lastError: error.slice(0, 200), lastErrorAt: now });
  return cool;
}

const iso = (ms: number) => (ms ? new Date(ms).toISOString() : null);

export function healthOf(id: string): AiProfileHealth {
  const s = states.get(id);
  const now = clock();
  return {
    id,
    failures: s?.failures ?? 0,
    coolingUntil: s && s.coolingUntil > now ? iso(s.coolingUntil) : null,
    lastError: s?.lastError ?? null,
    lastErrorAt: iso(s?.lastErrorAt ?? 0),
    lastOkAt: iso(s?.lastOkAt ?? 0),
  };
}
