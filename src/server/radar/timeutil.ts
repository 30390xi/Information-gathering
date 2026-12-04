/**
 * 通知调度用的时区工具：免打扰时段、每日定时、攒批窗口。
 * 只依赖 Intl，不引第三方时区库；夏令时切换当天可能有一小时误差，对通知调度可以接受。
 */
import type { MonitorNotify } from "../../shared/radar-types.ts";

const HHMM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

export function parseHHMM(s: string): number | null {
  const m = HHMM_RE.exec(String(s ?? "").trim());
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

export function isValidTimezone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** 某时刻在指定时区的「当天第几分钟」。 */
export function zonedMinutes(at: Date, tz: string): number {
  try {
    const parts = new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(at);
    const h = Number(parts.find((p) => p.type === "hour")?.value ?? 0);
    const m = Number(parts.find((p) => p.type === "minute")?.value ?? 0);
    return (h % 24) * 60 + m;
  } catch {
    return at.getUTCHours() * 60 + at.getUTCMinutes();
  }
}

export function parseQuiet(quiet: string): { start: number; end: number } | null {
  const [a, b] = String(quiet ?? "").split("-");
  const start = parseHHMM(a ?? "");
  const end = parseHHMM(b ?? "");
  if (start === null || end === null || start === end) return null;
  return { start, end };
}

export function inQuiet(quiet: string, tz: string, at = new Date()): boolean {
  const q = parseQuiet(quiet);
  if (!q) return false;
  const cur = zonedMinutes(at, tz);
  return q.start < q.end ? cur >= q.start && cur < q.end : cur >= q.start || cur < q.end;
}

/** 从 at 起，下一次到达「当天第 target 分钟」的时刻（target 恰好是现在则返回 at）。 */
export function nextZonedMinute(target: number, tz: string, at = new Date()): Date {
  const cur = zonedMinutes(at, tz);
  const delta = (target - cur + 1440) % 1440;
  const base = new Date(at.getTime());
  base.setUTCSeconds(0, 0);
  return delta === 0 ? at : new Date(base.getTime() + delta * 60_000);
}

/** 免打扰结束时刻；不在免打扰时段内返回 null。 */
export function quietEndsAt(quiet: string, tz: string, at = new Date()): Date | null {
  if (!inQuiet(quiet, tz, at)) return null;
  const q = parseQuiet(quiet)!;
  return nextZonedMinute(q.end, tz, at);
}

/** 新命中最早什么时候可以发出去（免打扰在发送时再判断，这里只算模式本身的等待）。 */
export function computeNotifyAfter(notify: MonitorNotify, at = new Date()): string {
  if (notify.mode === "batch") return new Date(at.getTime() + Math.max(1, notify.batchMinutes) * 60_000).toISOString();
  if (notify.mode === "daily") {
    const target = parseHHMM(notify.dailyAt) ?? 9 * 60;
    let next = nextZonedMinute(target, notify.timezone, at);
    if (next.getTime() <= at.getTime()) next = new Date(next.getTime() + 86_400_000);
    return next.toISOString();
  }
  return at.toISOString();
}
