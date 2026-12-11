/**
 * 图表（内联 SVG，按容器宽度绘制）。
 *
 * 口碑波形：每天一根柱，好评向上、差评向下，中评（灰）和待研判（紫）居中（各分一半到上下两侧），
 * 上下共用同一个刻度。差评的尖刺一眼就能看到。
 * 发散配色经 dataviz 校验：好评 #1d7fb3 / 差评 #d9442f 色盲区分度 ΔE 19.2（暗色 17.5）。
 */
import { useId, useMemo, useState, type KeyboardEvent, type ReactNode } from "react";
import { Table2, ChartColumn } from "lucide-react";
import type { DailyBucket } from "../../shared/types.ts";
import { useWidth } from "./lib/hooks.ts";
import { fmtDay, fmtNum, pct, weekday } from "./lib/format.ts";
import { cx, ToneSwatch, TONE_TEXT, type Tone } from "./ui.tsx";

const GAP = 2;
const RADIUS = 4;

function niceStep(max: number, target = 3): number {
  if (max <= 0) return 1;
  const raw = max / target;
  const pow = 10 ** Math.floor(Math.log10(raw));
  const n = raw / pow;
  return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : 10) * pow;
}

/** 只给外端加圆角的矩形 */
function segPath(x: number, y: number, w: number, h: number, roundTop: boolean, roundBottom: boolean): string {
  const r = Math.min(RADIUS, w / 2, h / 2);
  const rt = roundTop ? r : 0;
  const rb = roundBottom ? r : 0;
  return [
    `M${x},${y + rt}`,
    rt ? `Q${x},${y} ${x + rt},${y}` : `L${x},${y}`,
    `L${x + w - rt},${y}`,
    rt ? `Q${x + w},${y} ${x + w},${y + rt}` : `L${x + w},${y}`,
    `L${x + w},${y + h - rb}`,
    rb ? `Q${x + w},${y + h} ${x + w - rb},${y + h}` : `L${x + w},${y + h}`,
    `L${x + rb},${y + h}`,
    rb ? `Q${x},${y + h} ${x},${y + h - rb}` : `L${x},${y + h}`,
    "Z",
  ].join(" ");
}

type Seg = { tone: Tone; value: number };

function columnSegments(d: DailyBucket): { up: Seg[]; down: Seg[] } {
  // 从中线向外：待研判 → 中评 → 好评 / 差评（极性颜色在最外端）
  return {
    up: [
      { tone: "pending", value: d.pending / 2 },
      { tone: "neutral", value: d.neutral / 2 },
      { tone: "positive", value: d.positive },
    ],
    down: [
      { tone: "pending", value: d.pending / 2 },
      { tone: "neutral", value: d.neutral / 2 },
      { tone: "negative", value: d.negative },
    ],
  };
}

export const FILL: Record<Tone, string> = {
  positive: "var(--c-pos)",
  neutral: "var(--c-neu)",
  negative: "var(--c-neg)",
  pending: "var(--c-pend)",
  irrelevant: "transparent",
};

const SERIES: Tone[] = ["positive", "neutral", "negative", "pending"];

/** 印在色块上的文字颜色：按色块亮度取白字或深字（styles.css 里 --c-on-*，浅色、深色主题各自取对比度高的） */
export const ON_FILL: Record<Tone, string> = {
  positive: "text-on-pos",
  neutral: "text-on-neu",
  negative: "text-on-neg",
  pending: "text-on-pend",
  irrelevant: "text-ink-3",
};

export function Waveform({
  daily,
  height = 200,
  compact = false,
  label = "口碑波形",
  maxBar,
}: {
  daily: DailyBucket[];
  height?: number;
  compact?: boolean;
  label?: string;
  /** 柱子最宽多少像素（默认紧凑 8、完整 24；展示模式的大卡片用得宽一些） */
  maxBar?: number;
}) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const [active, setActive] = useState<number | null>(null);
  const [table, setTable] = useState(false);
  const titleId = useId();

  const totals = useMemo(
    () => daily.reduce((t, d) => ({ positive: t.positive + d.positive, neutral: t.neutral + d.neutral, negative: t.negative + d.negative, pending: t.pending + d.pending }), { positive: 0, neutral: 0, negative: 0, pending: 0 }),
    [daily],
  );

  const padL = compact ? 0 : 34;
  const padR = compact ? 0 : 8;
  const padT = compact ? 1 : 10;
  const padB = compact ? 1 : 24;
  const plotW = Math.max(0, width - padL - padR);
  const plotH = Math.max(10, height - padT - padB);
  const n = daily.length || 1;
  const slot = plotW / n;
  const barW = Math.max(2, Math.min(Math.min(24, maxBar ?? (compact ? 8 : 24)), slot * (compact ? 0.66 : 0.6)));

  const upMax = Math.max(1, ...daily.map((d) => d.positive + (d.neutral + d.pending) / 2));
  const downMax = Math.max(1, ...daily.map((d) => d.negative + (d.neutral + d.pending) / 2));
  const k = plotH / (upMax + downMax);
  const center = padT + upMax * k;
  const step = niceStep(Math.max(upMax, downMax));

  const columns = daily.map((d, i) => {
    const x = padL + i * slot + (slot - barW) / 2;
    const { up, down } = columnSegments(d);
    const paths: { tone: Tone; d: string }[] = [];
    const draw = (segs: Seg[], dir: 1 | -1) => {
      const visible = segs.filter((s) => s.value > 0);
      let offset = 0;
      visible.forEach((s, j) => {
        const h = Math.max(2, s.value * k);
        const outer = j === visible.length - 1;
        const gapBefore = j === 0 ? GAP / 2 : GAP;
        const y0 = dir === 1 ? center - offset - h : center + offset;
        const yy = dir === 1 ? y0 : y0 + gapBefore;
        const hh = Math.max(1, h - gapBefore);
        paths.push({ tone: s.tone, d: segPath(x, dir === 1 ? yy : yy, barW, hh, dir === 1 && outer, dir === -1 && outer) });
        offset += h;
      });
    };
    draw(up, 1);
    draw(down, -1);
    return { x, paths };
  });

  const labelEvery = Math.max(1, Math.ceil(40 / Math.max(slot, 1)));
  const onKey = (e: KeyboardEvent) => {
    if (e.key === "ArrowRight") setActive((a) => Math.min(n - 1, (a ?? -1) + 1));
    else if (e.key === "ArrowLeft") setActive((a) => Math.max(0, (a ?? n) - 1));
    else if (e.key === "Escape") setActive(null);
    else return;
    e.preventDefault();
  };

  const activeDay = active !== null ? daily[active] : null;
  const summary = `${label}：共 ${daily.length} 天，好评 ${totals.positive}，中评 ${totals.neutral}，差评 ${totals.negative}，待研判 ${totals.pending}`;

  return (
    <figure className="">
      {!compact && (
        <figcaption className="mb-2 flex flex-wrap items-center justify-between gap-2">
          <Legend tones={SERIES} />
          <button type="button" onClick={() => setTable((t) => !t)} className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[13px] text-ink-2 hover:bg-sunken hover:text-ink">
            {table ? <ChartColumn className="size-3.5" aria-hidden /> : <Table2 className="size-3.5" aria-hidden />}
            {table ? "看图表" : "看表格"}
          </button>
        </figcaption>
      )}
      {table ? (
        <DailyTable daily={daily} />
      ) : (
        <div ref={ref} className="relative" style={{ height }}>
          {width > 0 && (
            <svg
              width={width}
              height={height}
              role="img"
              aria-labelledby={titleId}
              tabIndex={compact ? -1 : 0}
              onKeyDown={onKey}
              onBlur={() => setActive(null)}
              className="block overflow-visible outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--c-btn)]"
            >
              <title id={titleId}>{summary}</title>
              {!compact &&
                [1, 2, 3].flatMap((i) => {
                  const v = step * i;
                  const out = [];
                  if (v <= upMax) out.push({ y: center - v * k, v, key: `u${i}` });
                  if (v <= downMax) out.push({ y: center + v * k, v, key: `d${i}` });
                  return out;
                }).map((t) => (
                  <g key={t.key}>
                    <line x1={padL} x2={width - padR} y1={t.y} y2={t.y} stroke="var(--c-grid)" strokeWidth={1} shapeRendering="crispEdges" />
                    {/* 离「好评」「差评」两个轴标题太近的刻度数字不画，避免叠在一起 */}
                    {Math.abs(t.y - (padT + 7)) > 13 && Math.abs(t.y - (height - padB - 6)) > 13 && (
                      <text x={padL - 6} y={t.y} dy="0.32em" textAnchor="end" className="tnum fill-[var(--c-ink-3)] text-[11px]">
                        {fmtNum(t.v)}
                      </text>
                    )}
                  </g>
                ))}
              {active !== null && <rect x={padL + active * slot} y={padT} width={slot} height={plotH} fill="var(--c-sunken)" />}
              {columns.map((c, i) => (
                <g key={i} opacity={active !== null && active !== i ? 0.55 : 1}>
                  {c.paths.map((p, j) => (
                    <path key={j} d={p.d} fill={FILL[p.tone]} />
                  ))}
                </g>
              ))}
              <line x1={padL} x2={width - padR} y1={center} y2={center} stroke="var(--c-axis)" strokeWidth={1} shapeRendering="crispEdges" />
              {!compact && (
                <>
                  <text x={padL - 6} y={padT + 2} dy="0.7em" textAnchor="end" className="fill-[var(--c-ink-3)] text-[11px]">
                    好评
                  </text>
                  <text x={padL - 6} y={height - padB - 2} textAnchor="end" className="fill-[var(--c-ink-3)] text-[11px]">
                    差评
                  </text>
                  {daily.map((d, i) =>
                    i % labelEvery === (n - 1) % labelEvery ? (
                      <text key={d.day} x={padL + i * slot + slot / 2} y={height - 6} textAnchor="middle" className="tnum fill-[var(--c-ink-3)] text-[11px]">
                        {fmtDay(d.day)}
                      </text>
                    ) : null,
                  )}
                </>
              )}
              {daily.map((d, i) => (
                <rect
                  key={d.day}
                  x={padL + i * slot}
                  y={0}
                  width={slot}
                  height={height}
                  fill="transparent"
                  onPointerEnter={() => setActive(i)}
                  onPointerMove={() => setActive(i)}
                  onPointerLeave={() => setActive(null)}
                />
              ))}
            </svg>
          )}
          {activeDay && active !== null && width > 0 && (
            <Tooltip x={padL + active * slot + slot / 2} width={width} top={compact ? height + 6 : 4} day={activeDay} />
          )}
        </div>
      )}
    </figure>
  );
}

function Tooltip({ x, width, top, day }: { x: number; width: number; top: number; day: DailyBucket }) {
  const left = Math.min(Math.max(x - 80, 0), Math.max(0, width - 160));
  const total = day.positive + day.neutral + day.negative + day.pending;
  return (
    <div role="status" className="pointer-events-none absolute z-10 w-40 rounded-md border border-line bg-panel px-3 py-2 text-[13px] shadow-lg" style={{ left, top }}>
      <div className="mb-1 text-ink-2">
        {fmtDay(day.day)} {weekday(day.day)}，共 <span className="tnum font-semibold text-ink">{total}</span> 条
      </div>
      {SERIES.map((t) => (
        <div key={t} className="flex items-center justify-between gap-3">
          <span className="flex items-center gap-1.5 text-ink-2">
            <span aria-hidden className="inline-block h-0.5 w-3 rounded" style={{ background: FILL[t] }} />
            {TONE_TEXT[t]}
          </span>
          <span className="tnum font-semibold text-ink">{day[t as keyof DailyBucket]}</span>
        </div>
      ))}
    </div>
  );
}

function DailyTable({ daily }: { daily: DailyBucket[] }) {
  return (
    <div className="max-h-72 overflow-auto rounded border border-line">
      <table className="w-full text-[13px]">
        <thead className="sticky top-0 bg-sunken text-ink-2">
          <tr>
            <th className="px-3 py-1.5 text-left font-medium">日期</th>
            {SERIES.map((t) => (
              <th key={t} className="px-3 py-1.5 text-right font-medium">
                {TONE_TEXT[t]}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="tnum">
          {[...daily].reverse().map((d) => (
            <tr key={d.day} className="border-t border-line">
              <td className="px-3 py-1.5">
                {d.day} {weekday(d.day)}
              </td>
              {SERIES.map((t) => (
                <td key={t} className="px-3 py-1.5 text-right">
                  {d[t as keyof DailyBucket]}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function Legend({ tones, onPick }: { tones: Tone[]; onPick?: (t: Tone) => void }) {
  return (
    <ul className="flex list-none flex-wrap items-center gap-x-4 gap-y-1 p-0 text-[13px] text-ink-2">
      {tones.map((t) => (
        <li key={t}>
          {onPick ? (
            <button type="button" onClick={() => onPick(t)} className="inline-flex items-center gap-1.5 rounded px-0.5 hover:text-ink">
              <ToneSwatch tone={t} />
              {TONE_TEXT[t]}
            </button>
          ) : (
            <span className="inline-flex items-center gap-1.5">
              <ToneSwatch tone={t} />
              {TONE_TEXT[t]}
            </span>
          )}
        </li>
      ))}
    </ul>
  );
}

/* ------------------------------------------------------------------ *
 * 情感占比：高分段条（≤ 4 段），放得下才在块里印百分比
 * ------------------------------------------------------------------ */

export function ShareBar({ counts, onPick, active }: { counts: Record<"positive" | "neutral" | "negative" | "pending", number>; onPick?: (t: Tone) => void; active?: Tone | null }) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const total = SERIES.reduce((n, t) => n + counts[t as keyof typeof counts], 0);
  const parts = SERIES.map((t) => ({ tone: t, value: counts[t as keyof typeof counts] })).filter((p) => p.value > 0);
  const gaps = Math.max(0, parts.length - 1) * GAP;
  return (
    <div>
      <div ref={ref} className="flex h-7 w-full" role="img" aria-label={SERIES.map((t) => `${TONE_TEXT[t]} ${counts[t as keyof typeof counts]} 条（${pct(counts[t as keyof typeof counts], total)}）`).join("，")}>
        {total === 0 ? (
          <div className="h-full w-full rounded bg-sunken" />
        ) : (
          parts.map((p, i) => {
            const w = ((width - gaps) * p.value) / total;
            const text = pct(p.value, total);
            const fits = w >= text.length * 7 + 14;
            const dim = active && active !== p.tone;
            return (
              <button
                key={p.tone}
                type="button"
                disabled={!onPick}
                onClick={() => onPick?.(p.tone)}
                title={`${TONE_TEXT[p.tone]} ${p.value} 条（${text}）`}
                className={cx("num flex h-full items-center rounded px-1.5 text-[12px] font-semibold transition-opacity", ON_FILL[p.tone], dim && "opacity-40")}
                style={{ width: Math.max(w, 2), marginLeft: i ? GAP : 0, background: FILL[p.tone] }}
              >
                {fits ? text : ""}
              </button>
            );
          })
        )}
      </div>
      <div className="mt-2">
        <Legend tones={SERIES} onPick={onPick} />
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ *
 * 排名横条：灰色是全部，红色是其中的差评（强调形态）
 * ------------------------------------------------------------------ */

export type BarRow = { key: string; label: string; count: number; negative: number };

export function BarList({ rows, onPick, activeKey, emptyText = "暂无数据" }: { rows: BarRow[]; onPick?: (key: string) => void; activeKey?: string | null; emptyText?: string }) {
  const max = Math.max(1, ...rows.map((r) => r.count));
  if (!rows.length) return <p className="py-2 text-[13px] text-ink-3">{emptyText}</p>;
  return (
    <div>
      <ul className="list-none space-y-1.5 p-0">
        {rows.map((r) => {
          const totalPct = (r.count / max) * 100;
          const negPct = r.count ? (r.negative / r.count) * totalPct : 0;
          const body = (
            <>
              <span className="w-20 shrink-0 truncate text-left text-[13px] text-ink">{r.label}</span>
              <span className="relative flex h-2.5 flex-1 items-center">
                {r.negative > 0 && <span className="h-full rounded-l-[2px]" style={{ width: `${negPct}%`, background: "var(--c-neg)", borderTopRightRadius: r.negative === r.count ? RADIUS : 0, borderBottomRightRadius: r.negative === r.count ? RADIUS : 0 }} />}
                {r.count > r.negative && (
                  <span
                    className="h-full"
                    style={{ width: `calc(${totalPct - negPct}% - ${r.negative > 0 ? GAP : 0}px)`, marginLeft: r.negative > 0 ? GAP : 0, background: "var(--c-bar)", borderTopRightRadius: RADIUS, borderBottomRightRadius: RADIUS }}
                  />
                )}
              </span>
              <span className="tnum w-24 shrink-0 text-right text-[13px] text-ink">
                {fmtNum(r.count)}
                {r.negative > 0 && <span className="ml-1.5 text-ink-2">差评 {r.negative}</span>}
              </span>
            </>
          );
          return (
            <li key={r.key}>
              {onPick ? (
                <button type="button" onClick={() => onPick(r.key)} className={cx("flex w-full items-center gap-3 rounded px-1 py-0.5 hover:bg-sunken", activeKey === r.key && "bg-sign-wash")}>
                  {body}
                </button>
              ) : (
                <div className="flex items-center gap-3 px-1 py-0.5">{body}</div>
              )}
            </li>
          );
        })}
      </ul>
      <div className="mt-3 flex gap-4 text-[12px] text-ink-2">
        <span className="inline-flex items-center gap-1.5">
          <span aria-hidden className="inline-block size-2.5 rounded-[3px]" style={{ background: "var(--c-bar)" }} />
          全部
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span aria-hidden className="inline-block size-2.5 rounded-[3px]" style={{ background: "var(--c-neg)" }} />
          其中差评
        </span>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ *
 * 单序列每日柱状图（AI 费用、Token 用量）：一种颜色，悬停或键盘左右键看当天明细，可以切换成表格
 * ------------------------------------------------------------------ */

export type BarDatum = { key: string; label: string; value: number };

export function ValueBars({
  data,
  height = 170,
  format,
  summary,
  tooltip,
  tableHead,
  tableRow,
}: {
  data: BarDatum[];
  height?: number;
  /** 坐标轴与表格里的数值格式 */
  format: (v: number) => string;
  /** 给读屏的整体说明 */
  summary: string;
  /** 悬停时的明细 */
  tooltip: (i: number) => ReactNode;
  tableHead: string[];
  tableRow: (i: number) => ReactNode[];
}) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const [active, setActive] = useState<number | null>(null);
  const [table, setTable] = useState(false);
  const titleId = useId();

  const padL = 52;
  const padR = 8;
  const padT = 10;
  const padB = 24;
  const plotW = Math.max(0, width - padL - padR);
  const plotH = Math.max(10, height - padT - padB);
  const n = data.length || 1;
  const slot = plotW / n;
  const barW = Math.max(2, Math.min(24, slot * 0.6));
  const max = Math.max(0, ...data.map((d) => d.value));
  const step = niceStep(max || 1);
  const top = Math.max(step, Math.ceil((max || 1) / step) * step);
  const k = plotH / top;
  const base = padT + plotH;
  const ticks: number[] = [];
  for (let v = step; v <= top + 1e-9; v += step) ticks.push(v);
  const labelEvery = Math.max(1, Math.ceil(40 / Math.max(slot, 1)));
  const onKey = (e: KeyboardEvent) => {
    if (e.key === "ArrowRight") setActive((a) => Math.min(n - 1, (a ?? -1) + 1));
    else if (e.key === "ArrowLeft") setActive((a) => Math.max(0, (a ?? n) - 1));
    else if (e.key === "Escape") setActive(null);
    else return;
    e.preventDefault();
  };

  return (
    <figure>
      <figcaption className="mb-2 flex justify-end">
        <button type="button" onClick={() => setTable((t) => !t)} className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[13px] text-ink-2 hover:bg-sunken hover:text-ink">
          {table ? <ChartColumn className="size-3.5" aria-hidden /> : <Table2 className="size-3.5" aria-hidden />}
          {table ? "看图表" : "看表格"}
        </button>
      </figcaption>
      {table ? (
        <div className="max-h-72 overflow-auto rounded border border-line">
          <table className="w-full text-[13px]">
            <thead className="sticky top-0 bg-sunken text-ink-2">
              <tr>
                {tableHead.map((h, i) => (
                  <th key={h} className={cx("px-3 py-1.5 font-medium", i ? "text-right" : "text-left")}>
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="tnum">
              {data
                .map((_, i) => i)
                .reverse()
                .map((i) => (
                  <tr key={data[i]!.key} className="border-t border-line">
                    {tableRow(i).map((cell, j) => (
                      <td key={j} className={cx("px-3 py-1.5", j ? "text-right" : "text-left")}>
                        {cell}
                      </td>
                    ))}
                  </tr>
                ))}
            </tbody>
          </table>
        </div>
      ) : (
        <div ref={ref} className="relative" style={{ height }}>
          {width > 0 && (
            <svg
              width={width}
              height={height}
              role="img"
              aria-labelledby={titleId}
              tabIndex={0}
              onKeyDown={onKey}
              onBlur={() => setActive(null)}
              className="block overflow-visible outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--c-btn)]"
            >
              <title id={titleId}>{summary}</title>
              {ticks.map((v) => (
                <g key={v}>
                  <line x1={padL} x2={width - padR} y1={base - v * k} y2={base - v * k} stroke="var(--c-grid)" strokeWidth={1} shapeRendering="crispEdges" />
                  <text x={padL - 6} y={base - v * k} dy="0.32em" textAnchor="end" className="tnum fill-[var(--c-ink-3)] text-[11px]">
                    {format(v)}
                  </text>
                </g>
              ))}
              {active !== null && <rect x={padL + active * slot} y={padT} width={slot} height={plotH} fill="var(--c-sunken)" />}
              {data.map((d, i) => {
                if (d.value <= 0) return null;
                const h = Math.max(2, d.value * k);
                return <path key={d.key} d={segPath(padL + i * slot + (slot - barW) / 2, base - h, barW, h, true, false)} fill="var(--c-series)" opacity={active !== null && active !== i ? 0.55 : 1} />;
              })}
              <line x1={padL} x2={width - padR} y1={base} y2={base} stroke="var(--c-axis)" strokeWidth={1} shapeRendering="crispEdges" />
              {data.map((d, i) =>
                i % labelEvery === (n - 1) % labelEvery ? (
                  <text key={d.key} x={padL + i * slot + slot / 2} y={height - 6} textAnchor="middle" className="tnum fill-[var(--c-ink-3)] text-[11px]">
                    {d.label}
                  </text>
                ) : null,
              )}
              {data.map((d, i) => (
                <rect
                  key={d.key}
                  x={padL + i * slot}
                  y={0}
                  width={slot}
                  height={height}
                  fill="transparent"
                  onPointerEnter={() => setActive(i)}
                  onPointerMove={() => setActive(i)}
                  onPointerLeave={() => setActive(null)}
                />
              ))}
            </svg>
          )}
          {active !== null && width > 0 && (
            <div
              role="status"
              className="pointer-events-none absolute z-10 w-48 rounded-md border border-line bg-panel px-3 py-2 text-[13px] shadow-lg"
              style={{ left: Math.min(Math.max(padL + active * slot + slot / 2 - 96, 0), Math.max(0, width - 192)), top: 4 }}
            >
              {tooltip(active)}
            </div>
          )}
        </div>
      )}
    </figure>
  );
}
