/**
 * 简报的统计区间（一律按北京时间）。
 *
 *   日报：endDay 当天 00:00–24:00；周报：截至 endDay 的 7 天（含 endDay）。
 *   区间还没结束（例如「今天」）时统计到现在为止；对比的上一期是整体往前挪一天 / 一周的同样时段，
 *   这样「今天截至 15:00」对比的是「昨天截至 15:00」，比较才公平。
 *   统计按发布时间，和看板一致。
 */
import { beijingDay } from "../collect/projects.ts";
import type { BriefPeriod } from "../../shared/types.ts";

const DAY = 86_400_000;

export type BriefWindow = {
  start: string;
  end: string;
  prevStart: string;
  prevEnd: string;
  /** 区间还没结束 */
  partial: boolean;
};

export function isDay(s: unknown): s is string {
  if (typeof s !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const t = Date.parse(`${s}T00:00:00+08:00`);
  return Number.isFinite(t) && beijingDay(new Date(t)) === s;
}

export function dayStartMs(day: string): number {
  return Date.parse(`${day}T00:00:00+08:00`);
}

export function shiftDay(day: string, n: number): string {
  return beijingDay(new Date(dayStartMs(day) + n * DAY + 12 * 3_600_000));
}

export function periodDays(period: BriefPeriod): number {
  return period === "weekly" ? 7 : 1;
}

export function briefWindow(period: BriefPeriod, endDay: string, now = new Date()): BriefWindow {
  const len = periodDays(period);
  const startMs = dayStartMs(shiftDay(endDay, -(len - 1)));
  const fullEnd = dayStartMs(endDay) + DAY;
  const endMs = Math.min(fullEnd, now.getTime());
  if (endMs <= startMs) throw new Error("统计区间还没开始，请选择今天或更早的日期");
  const shift = len * DAY;
  const iso = (ms: number) => new Date(ms).toISOString();
  return { start: iso(startMs), end: iso(endMs), prevStart: iso(startMs - shift), prevEnd: iso(endMs - shift), partial: endMs < fullEnd };
}

/** 「12月4日」；不是今年的带年份 */
export function dayLabel(day: string, now = new Date()): string {
  const [y, m, d] = day.split("-");
  return `${y !== beijingDay(now).slice(0, 4) ? `${y}年` : ""}${Number(m)}月${Number(d)}日`;
}

/** 北京时间的「HH:MM」 */
export function hhmm(iso: string): string {
  return new Date(Date.parse(iso) + 8 * 3_600_000).toISOString().slice(11, 16);
}

/** 北京时间的「2026-12-05 08:00」 */
export function beijingDateTime(iso: string): string {
  return new Date(Date.parse(iso) + 8 * 3_600_000).toISOString().slice(0, 16).replace("T", " ");
}

/** 「12月4日 00:00 – 24:00」「11月28日 00:00 – 12月4日 24:00」「12月5日 00:00 – 15:20」 */
export function rangeText(w: BriefWindow, now = new Date()): string {
  const startDay = beijingDay(new Date(w.start));
  const lastDay = w.partial ? beijingDay(new Date(w.end)) : beijingDay(new Date(Date.parse(w.end) - 1));
  const endClock = w.partial ? hhmm(w.end) : "24:00";
  return `${dayLabel(startDay, now)} 00:00 – ${lastDay === startDay ? "" : `${dayLabel(lastDay, now)} `}${endClock}`;
}

export function compareText(period: BriefPeriod, partial: boolean): string {
  return `${period === "weekly" ? "前一周" : "前一日"}${partial ? "同时段" : ""}`;
}

/** 「九寨沟舆情日报 · 12月4日」「舆情周报 · 11月28日–12月4日（截至 15:20）」 */
export function briefTitle(scopeName: string | null, period: BriefPeriod, endDay: string, w: BriefWindow, now = new Date()): string {
  const kind = period === "weekly" ? "舆情周报" : "舆情日报";
  const range = period === "weekly" ? `${dayLabel(shiftDay(endDay, -6), now)}–${dayLabel(endDay, now)}` : dayLabel(endDay, now);
  return `${scopeName ?? ""}${kind} · ${range}${w.partial ? `（截至 ${hhmm(w.end)}）` : ""}`;
}

/** 北京时间的日期、几点几分、星期几（1 = 周一 … 7 = 周日） */
export function beijingClock(now: Date): { day: string; minutes: number; weekday: number } {
  const t = new Date(now.getTime() + 8 * 3_600_000);
  return { day: t.toISOString().slice(0, 10), minutes: t.getUTCHours() * 60 + t.getUTCMinutes(), weekday: t.getUTCDay() || 7 };
}
