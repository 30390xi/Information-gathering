/** 时间与数字的展示格式（统一按北京时间）。 */

const TZ = "Asia/Shanghai";

function parts(d: Date): Record<string, string> {
  const out: Record<string, string> = {};
  for (const p of new Intl.DateTimeFormat("zh-CN", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false }).formatToParts(d)) {
    out[p.type] = p.value;
  }
  return out;
}

/** 「11月4日 15:59」；跨年时带年份 */
export function fmtTime(iso: string | null | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const p = parts(d);
  const thisYear = parts(new Date()).year;
  const day = `${Number(p.month)}月${Number(p.day)}日`;
  return `${p.year !== thisYear ? `${p.year}年` : ""}${day} ${p.hour}:${p.minute}`;
}

export function fmtDate(iso: string | null | undefined): string {
  if (!iso) return "";
  const p = parts(new Date(iso));
  return `${p.year}-${p.month}-${p.day}`;
}

/** 「刚刚」「12 分钟前」「3 小时前」「昨天 15:00」，更早的用日期 */
export function fmtAgo(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return "";
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return "";
  const diff = now - t;
  if (diff < 0) {
    const ahead = -diff;
    if (ahead < 60_000) return "马上";
    if (ahead < 3_600_000) return `${Math.round(ahead / 60_000)} 分钟后`;
    if (ahead < 86_400_000) return `${Math.round(ahead / 3_600_000)} 小时后`;
    return fmtTime(iso);
  }
  if (diff < 60_000) return "刚刚";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  if (diff < 2 * 86_400_000) return `昨天 ${parts(new Date(t)).hour}:${parts(new Date(t)).minute}`;
  return fmtTime(iso);
}

/** 「12/04」——图表坐标轴用 */
export function fmtDay(day: string): string {
  const [, m, d] = day.split("-");
  return `${Number(m)}/${Number(d)}`;
}

export function weekday(day: string): string {
  const d = new Date(`${day}T12:00:00+08:00`);
  return ["周日", "周一", "周二", "周三", "周四", "周五", "周六"][d.getUTCDay()] ?? "";
}

/** 1,284 / 1.3万 / 2.1亿 */
export function fmtNum(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return "–";
  if (Math.abs(n) >= 1e8) return `${(n / 1e8).toFixed(1).replace(/\.0$/, "")}亿`;
  if (Math.abs(n) >= 1e4) return `${(n / 1e4).toFixed(1).replace(/\.0$/, "")}万`;
  return n.toLocaleString("zh-CN");
}

export function pct(part: number, total: number): string {
  if (!total) return "0%";
  const v = (part / total) * 100;
  return `${v < 10 && v > 0 ? v.toFixed(1) : Math.round(v)}%`;
}

export function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

export function todayLabel(): string {
  const d = new Date();
  const p = parts(d);
  const wd = new Intl.DateTimeFormat("zh-CN", { timeZone: TZ, weekday: "long" }).format(d);
  return `${Number(p.month)}月${Number(p.day)}日 ${wd}`;
}

/** 北京时间的「15:20」 */
export function fmtClock(iso: string): string {
  const p = parts(new Date(iso));
  return `${p.hour}:${p.minute}`;
}

/** 「2026-12-04」→「12月4日」（不是今年的带年份） */
export function fmtDayCn(day: string): string {
  const [y, m, d] = day.split("-");
  return `${y !== parts(new Date()).year ? `${y}年` : ""}${Number(m)}月${Number(d)}日`;
}

/** 北京时间的日期往前 / 往后挪几天（YYYY-MM-DD） */
export function shiftDay(day: string, n: number): string {
  return fmtDate(new Date(Date.parse(`${day}T12:00:00+08:00`) + n * 86_400_000).toISOString());
}

/** 北京时间今天（YYYY-MM-DD） */
export function todayDay(): string {
  return fmtDate(new Date().toISOString());
}

/** 星期几：1 = 周一 … 7 = 周日 */
export function weekdayOf(day: string): number {
  return new Date(`${day}T12:00:00+08:00`).getUTCDay() || 7;
}

/** 距离某个时刻还有几天（向上取整；已经过去为 0 或负数） */
export function daysUntil(iso: string, now = Date.now()): number {
  return Math.ceil((Date.parse(iso) - now) / 86_400_000);
}
