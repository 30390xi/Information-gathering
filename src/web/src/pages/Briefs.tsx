/**
 * 舆情简报：列表（全部 / 某个项目）、生成对话框、简报详情（复制、下载 Markdown、导出 PDF、推送）。
 *
 * 简报正文由结构化数据渲染，打印样式（@media print）去掉菜单和按钮，浏览器「另存为 PDF」即可得到排版好的文档。
 */
import { useEffect, useMemo, useState } from "react";
import { ArrowLeft, CircleCheck, ClipboardCopy, Copy, Download, FileText, Lightbulb, Printer, RefreshCw, Send, Trash2, TriangleAlert } from "lucide-react";
import type { BriefChannelView, BriefContent, BriefPeriod, BriefSchedule, BriefSummary, BriefView, Paged } from "../../../shared/types.ts";
import { BRIEF_PERIOD_TEXT, BRIEF_TRIGGER_TEXT, PLATFORM_LABEL } from "../../../shared/types.ts";
import { api, qs } from "../lib/api.ts";
import { copyText } from "../lib/clipboard.ts";
import { useApi } from "../lib/hooks.ts";
import { fmtAgo, fmtClock, fmtDate, fmtDayCn, fmtNum, fmtTime, shiftDay, todayDay, weekdayOf } from "../lib/format.ts";
import { navigate } from "../lib/router.ts";
import { BarList, ShareBar, Waveform } from "../charts.tsx";
import { Button, Dialog, Empty, ErrorNote, Field, Pager, Panel, RiskTag, Segmented, Spinner, cx, useToast } from "../ui.tsx";
import { useProjects } from "../App.tsx";

/* ------------------------------------------------------------------ *
 * 小工具
 * ------------------------------------------------------------------ */

/** 「12月4日 00:00 – 24:00」「11月28日 00:00 – 12月4日 24:00」「12月5日 00:00 – 15:20」 */
export function rangeLabel(b: Pick<BriefView, "windowStart" | "windowEnd" | "partial">): string {
  const startDay = fmtDate(b.windowStart);
  const lastDay = fmtDate(b.partial ? b.windowEnd : new Date(Date.parse(b.windowEnd) - 1).toISOString());
  return `${fmtDayCn(startDay)} 00:00 – ${lastDay === startDay ? "" : `${fmtDayCn(lastDay)} `}${b.partial ? fmtClock(b.windowEnd) : "24:00"}`;
}

type ChangeKind = "pct" | "count" | "score";

function change(cur: number | null, prev: number | null, kind: ChangeKind): { text: string; dir: -1 | 0 | 1 } {
  if (cur === null || prev === null) return { text: "–", dir: 0 };
  if (kind === "pct") {
    if (!prev) return cur ? { text: `+${cur}`, dir: 1 } : { text: "持平", dir: 0 };
    const p = Math.round(((cur - prev) / prev) * 100);
    return p === 0 ? { text: "持平", dir: 0 } : { text: p > 0 ? `↑${p}%` : `↓${-p}%`, dir: p > 0 ? 1 : -1 };
  }
  const d = kind === "score" ? Math.round((cur - prev) * 10) / 10 : cur - prev;
  if (d === 0) return { text: "持平", dir: 0 };
  const abs = kind === "score" ? Math.abs(d).toFixed(1) : String(Math.abs(d));
  return { text: d > 0 ? `+${abs}` : `−${abs}`, dir: d > 0 ? 1 : -1 };
}

/** 变化量：方向配合「涨是好事还是坏事」上色，文字（箭头、正负号）本身就能读懂 */
function Delta({ cur, prev, kind, good }: { cur: number | null; prev: number | null; kind: ChangeKind; good: "up" | "down" | "none" }) {
  const c = change(cur, prev, kind);
  const tone = c.dir === 0 || good === "none" ? "text-ink-2" : c.dir > 0 === (good === "up") ? "text-ok" : "text-high";
  return <span className={cx("tnum whitespace-nowrap", tone)}>{c.text}</span>;
}

function matchesChannel(ch: BriefChannelView, b: BriefView): boolean {
  if (!ch.enabled || !ch.periods.includes(b.period)) return false;
  if (b.scope === "all") return ch.includeOverview;
  if (ch.projects === "all") return true;
  if (ch.projects === "none") return false;
  return b.projectId !== null && ch.projects.includes(b.projectId);
}

const WEEKDAY_TEXT = ["", "周一", "周二", "周三", "周四", "周五", "周六", "周日"];
const hourText = (h: number) => `${String(h).padStart(2, "0")}:00`;

/* ------------------------------------------------------------------ *
 * 生成简报
 * ------------------------------------------------------------------ */

/** projectId：undefined = 让用户选范围；null = 全部项目汇总；数字 = 指定项目 */
export function GenerateBriefDialog({ open, onClose, projectId }: { open: boolean; onClose: () => void; projectId?: number | null }) {
  const toast = useToast();
  const { projects } = useProjects();
  const today = todayDay();
  const [scope, setScope] = useState<number | "all">(projectId ?? "all");
  const [period, setPeriod] = useState<BriefPeriod>("daily");
  const [endDay, setEndDay] = useState(today);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!open) return;
    setScope(projectId ?? "all");
    setEndDay(todayDay());
    setError(null);
  }, [open, projectId]);

  const lastSunday = shiftDay(today, -weekdayOf(today));
  const quick =
    period === "daily"
      ? [
          { label: "今天", day: today },
          { label: "昨天", day: shiftDay(today, -1) },
        ]
      : [
          { label: "最近 7 天", day: today },
          { label: "上周（周一至周日）", day: lastSunday },
        ];
  const startDay = period === "weekly" ? shiftDay(endDay, -6) : endDay;
  const isToday = endDay === today;
  const preview =
    period === "daily"
      ? `统计 ${fmtDayCn(endDay)}${isToday ? " 00:00 至现在" : "全天"}，对比前一日${isToday ? "同时段" : ""}`
      : `统计 ${fmtDayCn(startDay)}–${fmtDayCn(endDay)}${isToday ? "（截至现在）" : ""}，对比前一周${isToday ? "同时段" : ""}`;
  const scopeName = scope === "all" ? "全部项目" : projects.find((p) => p.id === scope)?.name ?? "";

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      const v = await api.post<BriefView>("/api/briefs", { period, endDay, projectId: scope === "all" ? null : scope });
      toast("开始生成：统计数据并由 AI 撰写，通常几秒到半分钟");
      onClose();
      navigate(`/briefs/${v.id}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="生成简报"
      width={500}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            取消
          </Button>
          <Button variant="primary" busy={busy} icon={<FileText className="size-4" aria-hidden />} onClick={() => void submit()}>
            生成{BRIEF_PERIOD_TEXT[period]}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        {projectId === undefined ? (
          <Field label="范围">
            <select className="field" value={scope} onChange={(e) => setScope(e.target.value === "all" ? "all" : Number(e.target.value))}>
              <option value="all">全部项目（汇总各景区）</option>
              {projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </Field>
        ) : (
          <p className="text-[14px]">
            <span className="text-ink-2">范围：</span>
            <span className="font-medium">{scopeName || "全部项目"}</span>
          </p>
        )}
        <div>
          <span className="mb-1.5 block text-[13px] font-medium">类型</span>
          <Segmented
            label="简报类型"
            value={period}
            options={[
              { value: "daily", label: "日报" },
              { value: "weekly", label: "周报" },
            ]}
            onChange={(v) => {
              setPeriod(v);
              setEndDay(today);
            }}
          />
        </div>
        <div>
          <span className="mb-1.5 block text-[13px] font-medium">{period === "daily" ? "统计哪一天" : "统计截至哪一天"}</span>
          <div className="flex flex-wrap items-center gap-2">
            {quick.map((q) => (
              <Button key={q.label} size="sm" variant={endDay === q.day ? "primary" : "secondary"} aria-pressed={endDay === q.day} onClick={() => setEndDay(q.day)}>
                {q.label}
              </Button>
            ))}
            <input type="date" aria-label="日期" className="field !w-auto !py-1 text-[13px]" max={today} value={endDay} onChange={(e) => e.target.value && setEndDay(e.target.value)} />
          </div>
          <p className="mt-2 text-[13px] text-ink-2">{preview}。</p>
        </div>
        <p className="text-[13px] leading-relaxed text-ink-3">
          简报汇总声量变化、核心负面事件 Top 3、高频槽点和应对建议。生成后可以复制、导出 Markdown / PDF，或推送到工作群。
        </p>
        {error && <ErrorNote message={error} />}
      </div>
    </Dialog>
  );
}

/* ------------------------------------------------------------------ *
 * 列表
 * ------------------------------------------------------------------ */

function ScheduleNote({ projectId }: { projectId?: number }) {
  const schedule = useApi<BriefSchedule>("/api/settings/brief");
  const channels = useApi<BriefChannelView[]>("/api/brief-channels");
  const s = schedule.data;
  if (!s) return null;
  const parts: string[] = [];
  const target = projectId ? s.projects : s.overview || s.projects;
  if (target && s.daily.enabled) parts.push(`每天 ${hourText(s.daily.hour)} 生成前一天的日报`);
  if (target && s.weekly.enabled) parts.push(`每${WEEKDAY_TEXT[s.weekly.weekday]} ${hourText(s.weekly.hour)} 生成${s.weekly.weekday === 1 ? "上周" : "近 7 天"}的周报`);
  const active = (channels.data ?? []).filter((c) => c.enabled).length;
  return (
    <p className="text-[13px] text-ink-2">
      {parts.length ? `定时：${parts.join("，")}` : projectId ? "项目简报没有开启定时生成" : "定时生成没有开启"}
      {parts.length > 0 && (active ? `，按规则推送到 ${active} 个渠道` : "，还没有配置推送渠道")}。
      <a href="#/settings/brief" className="ml-1 text-ink underline-offset-2 hover:underline">
        设置
      </a>
    </p>
  );
}

function StatusText({ b }: { b: BriefSummary }) {
  if (b.status === "generating") return <Spinner label="生成中" />;
  if (b.status === "failed")
    return (
      <span className="inline-flex items-center gap-1 text-high" title={b.error ?? ""}>
        <TriangleAlert className="size-3.5" aria-hidden />
        失败
      </span>
    );
  const failed = b.pushLog.filter((r) => !r.ok).length;
  const ok = b.pushLog.filter((r) => r.ok).length;
  return (
    <span className="text-ink-2">
      已生成
      {ok > 0 && <span className="ml-1.5 text-ink-3">· 推送 {ok} 次</span>}
      {failed > 0 && <span className="ml-1.5 text-high">· 失败 {failed}</span>}
    </span>
  );
}

/** projectId：嵌在项目页「舆情简报」标签里时只看这个项目 */
export function BriefsPage({ projectId }: { projectId?: number }) {
  const { projects } = useProjects();
  const [period, setPeriod] = useState<"" | BriefPeriod>("");
  const [scope, setScope] = useState<string>("");
  const [page, setPage] = useState(1);
  const [creating, setCreating] = useState(false);
  const scopeParams = projectId ? { projectId } : scope === "all" ? { scope: "all" } : scope ? { projectId: Number(scope) } : {};
  const list = useApi<Paged<BriefSummary>>(`/api/briefs${qs({ ...scopeParams, period, page, pageSize: 20 })}`, { refreshMs: 30_000 });
  const generating = (list.data?.items ?? []).some((b) => b.status === "generating");
  useEffect(() => {
    if (!generating) return;
    const t = setInterval(() => void list.reload(), 3_000);
    return () => clearInterval(t);
  }, [generating, list.reload]);

  return (
    <div className="max-w-[1240px]">
      {!projectId && (
        <header className="mb-4 flex flex-wrap items-end justify-between gap-4">
          <div>
            <h1 className="text-[26px] font-bold">舆情简报</h1>
            <p className="mt-1.5 max-w-[52em] text-ink-2">按日、按周汇总各景区的声量变化、核心负面事件 Top 3、高频槽点与应对建议，给管理层看。可以一键复制、导出 Markdown / PDF，或推送到工作群。</p>
          </div>
          <Button variant="primary" icon={<FileText className="size-4" aria-hidden />} onClick={() => setCreating(true)}>
            生成简报
          </Button>
        </header>
      )}
      <div className="mb-4 flex flex-wrap items-center gap-3">
        <Segmented
          label="类型"
          value={period}
          options={[
            { value: "", label: "全部" },
            { value: "daily", label: "日报" },
            { value: "weekly", label: "周报" },
          ]}
          onChange={(v) => {
            setPeriod(v);
            setPage(1);
          }}
        />
        {!projectId && (
          <select aria-label="范围" className="field !w-auto" value={scope} onChange={(e) => (setScope(e.target.value), setPage(1))}>
            <option value="">全部简报</option>
            <option value="all">汇总简报（全部项目）</option>
            {projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        )}
        <div className="flex-1">
          <ScheduleNote projectId={projectId} />
        </div>
      </div>

      {list.error && <ErrorNote message={list.error} onRetry={() => void list.reload()} />}
      {!list.data && !list.error && <Spinner />}
      {list.data && !list.data.items.length && (
        <Empty
          title="还没有简报"
          action={
            <Button variant="primary" icon={<FileText className="size-4" aria-hidden />} onClick={() => setCreating(true)}>
              生成第一份简报
            </Button>
          }
        >
          {projectId ? "为这个项目生成日报或周报；也可以在「系统设置 → 推送与预警」里开启项目简报的定时生成。" : "到点会自动生成汇总日报和周报，也可以现在手动生成。"}
        </Empty>
      )}
      {list.data && list.data.items.length > 0 && (
        <div className={cx("overflow-x-auto rounded-lg border border-line bg-panel", list.loading && "opacity-70")}>
          <table className="w-full min-w-[860px] text-[14px]">
            <thead className="bg-sunken text-left text-[13px] text-ink-2">
              <tr>
                <th className="px-4 py-2 font-medium">简报</th>
                {!projectId && <th className="px-3 py-2 font-medium">范围</th>}
                <th className="px-3 py-2 text-right font-medium">声量</th>
                <th className="px-3 py-2 text-right font-medium">差评</th>
                <th className="px-3 py-2 font-medium">状态</th>
                <th className="px-3 py-2 font-medium">生成</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {list.data.items.map((b) => (
                <tr key={b.id} className="align-top">
                  <td className="max-w-[560px] px-4 py-2.5">
                    <a href={`#/briefs/${b.id}`} className="font-medium text-ink no-underline hover:underline">
                      {b.title}
                    </a>
                    {b.headline && <p className="mt-0.5 line-clamp-1 text-[13px] text-ink-3">{b.headline}</p>}
                  </td>
                  {!projectId && <td className="px-3 py-2.5 whitespace-nowrap text-ink-2">{b.scope === "all" ? "全部项目" : b.projectName ?? "已删除的项目"}</td>}
                  <td className="px-3 py-2.5 text-right whitespace-nowrap">
                    {b.current ? (
                      <>
                        <span className="tnum">{fmtNum(b.current.total)}</span>
                        <span className="ml-1.5 text-[12px]">
                          <Delta cur={b.current.total} prev={b.previous?.total ?? null} kind="pct" good="none" />
                        </span>
                      </>
                    ) : (
                      <span className="text-ink-3">–</span>
                    )}
                  </td>
                  <td className="px-3 py-2.5 text-right whitespace-nowrap">
                    {b.current ? (
                      <>
                        <span className="tnum">{fmtNum(b.current.negative)}</span>
                        <span className="ml-1.5 text-[12px]">
                          <Delta cur={b.current.negative} prev={b.previous?.negative ?? null} kind="count" good="down" />
                        </span>
                      </>
                    ) : (
                      <span className="text-ink-3">–</span>
                    )}
                  </td>
                  <td className="px-3 py-2.5 text-[13px] whitespace-nowrap">
                    <StatusText b={b} />
                  </td>
                  <td className="px-3 py-2.5 text-[13px] whitespace-nowrap text-ink-2">
                    {BRIEF_TRIGGER_TEXT[b.trigger]} · {fmtTime(b.finishedAt ?? b.createdAt)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="flex justify-end border-t border-line px-4 py-2.5">
            <Pager page={list.data.page} pageSize={list.data.pageSize} total={list.data.total} onPage={setPage} />
          </div>
        </div>
      )}
      <GenerateBriefDialog open={creating} onClose={() => setCreating(false)} projectId={projectId} />
    </div>
  );
}

/** 总览右侧：最新一份汇总简报 */
export function LatestBriefPanel() {
  const latest = useApi<Paged<BriefSummary>>("/api/briefs?scope=all&pageSize=1", { refreshMs: 60_000 });
  const schedule = useApi<BriefSchedule>("/api/settings/brief");
  const b = latest.data?.items[0];
  const s = schedule.data;
  return (
    <Panel
      title="最新简报"
      actions={
        <a href="#/briefs" className="text-[13px] text-ink-2 no-underline hover:text-ink hover:underline">
          全部简报
        </a>
      }
    >
      {!latest.data ? (
        <Spinner />
      ) : b ? (
        <div>
          <a href={`#/briefs/${b.id}`} className="font-semibold text-ink no-underline hover:underline">
            {b.title}
          </a>
          {b.status === "generating" && <p className="mt-1.5 text-[13px] text-ink-3">正在生成…</p>}
          {b.status === "failed" && <p className="mt-1.5 text-[13px] text-high">生成失败：{b.error}</p>}
          {b.status === "ready" && b.headline && <p className="mt-1.5 line-clamp-3 text-[13px] leading-relaxed text-ink-2">{b.headline}</p>}
          <p className="mt-2 text-[12px] text-ink-3">
            {BRIEF_TRIGGER_TEXT[b.trigger]}生成 · {fmtAgo(b.finishedAt ?? b.createdAt)}
          </p>
        </div>
      ) : (
        <p className="text-[13px] leading-relaxed text-ink-2">
          还没有简报。
          {s && s.overview && s.daily.enabled ? `每天 ${hourText(s.daily.hour)} 会自动生成前一天的汇总日报，` : ""}
          也可以点上方「生成简报」。
        </p>
      )}
    </Panel>
  );
}

/* ------------------------------------------------------------------ *
 * 简报正文（屏幕与打印共用）
 * ------------------------------------------------------------------ */

const CN_NUM = ["一", "二", "三", "四", "五", "六"];

function Section({ n, title, children, hint }: { n: number; title: string; children: React.ReactNode; hint?: React.ReactNode }) {
  return (
    <section className="mt-8 border-t border-line pt-6" aria-labelledby={`brief-s${n}`}>
      <h2 id={`brief-s${n}`} className="mb-4 flex break-after-avoid flex-wrap items-baseline gap-x-3 text-[18px] font-semibold">
        <span>
          {CN_NUM[n - 1]}、{title}
        </span>
        {hint && <span className="text-[13px] font-normal text-ink-3">{hint}</span>}
      </h2>
      {children}
    </section>
  );
}

function Kpi({ label, value, unit, delta }: { label: string; value: string; unit?: string; delta: React.ReactNode }) {
  return (
    <div className="break-inside-avoid rounded-md border border-line px-4 py-3">
      <div className="text-[13px] text-ink-2">{label}</div>
      <div className="mt-1 flex items-baseline gap-1">
        <span className="num text-[26px] leading-tight font-semibold">{value}</span>
        {unit && <span className="text-[13px] text-ink-2">{unit}</span>}
      </div>
      <div className="mt-1 text-[12px] text-ink-3">{delta}</div>
    </div>
  );
}

export function BriefDocument({ brief: b }: { brief: BriefView & { content: BriefContent } }) {
  const c = b.content;
  const cur = c.current;
  const prev = c.previous;
  const maxComplaint = Math.max(1, ...c.complaints.map((x) => x.count));
  let n = 1;
  const writer = c.writer === "ai" ? `AI 撰写${b.aiModel ? `（${b.aiModel}）` : ""}` : "规则生成";
  return (
    <article className="rounded-lg border border-line bg-panel px-5 py-6 md:px-10 md:py-8 print:border-0 print:p-0">
      <header>
        <p className="flex flex-wrap items-center gap-2 text-[13px] text-ink-2">
          <span className="rounded bg-sign-wash px-2 py-0.5 font-medium text-ink">{b.period === "weekly" ? "舆情周报" : "舆情日报"}</span>
          <span>{b.scope === "all" ? "全部项目汇总" : b.projectName ?? "已删除的项目"}</span>
        </p>
        <h1 className="mt-2.5 text-[24px] leading-snug font-bold">{b.title}</h1>
        <p className="mt-2 text-[13px] leading-relaxed text-ink-3">
          统计区间 {rangeLabel(b)}（北京时间，按发布时间）· 对比{c.compareText} · {BRIEF_TRIGGER_TEXT[b.trigger]}生成于 {fmtTime(b.finishedAt ?? b.createdAt)} · {writer}
        </p>
      </header>

      <Section n={n++} title="总体态势">
        <p className="rounded-md border-l-4 border-btn bg-sign-wash/60 px-4 py-3 text-[16px] leading-relaxed font-semibold">{c.headline}</p>
        {c.overview && <p className="mt-3 text-[15px] leading-relaxed">{c.overview}</p>}
        <div className="mt-4 grid grid-cols-2 gap-3 md:grid-cols-4 print:grid-cols-4">
          <Kpi label="声量" value={fmtNum(cur.total)} unit="条" delta={<>较{c.compareText} <Delta cur={cur.total} prev={prev.total} kind="pct" good="none" /></>} />
          <Kpi label="差评" value={fmtNum(cur.negative)} unit="条" delta={<>较{c.compareText} <Delta cur={cur.negative} prev={prev.negative} kind="count" good="down" /></>} />
          <Kpi label="高风险" value={fmtNum(cur.highRisk)} unit="条" delta={<>较{c.compareText} <Delta cur={cur.highRisk} prev={prev.highRisk} kind="count" good="down" /></>} />
          <Kpi
            label="平均分"
            value={cur.avgScore === null ? "–" : cur.avgScore.toFixed(1)}
            unit={cur.avgScore === null ? undefined : "/ 5"}
            delta={<>较{c.compareText} <Delta cur={cur.avgScore} prev={prev.avgScore} kind="score" good="up" /></>}
          />
        </div>
        <div className="mt-5 grid grid-cols-1 gap-6 md:grid-cols-2 print:grid-cols-2">
          <div className="break-inside-avoid">
            <h3 className="mb-2 text-[13px] font-medium text-ink-2">情感占比</h3>
            <ShareBar counts={{ positive: cur.positive, neutral: cur.neutral, negative: cur.negative, pending: cur.pending }} />
          </div>
          <div className="break-inside-avoid">
            <h3 className="mb-2 text-[13px] font-medium text-ink-2">平台分布</h3>
            <BarList rows={c.platforms.slice(0, 6).map((p) => ({ key: p.platform, label: PLATFORM_LABEL[p.platform], count: p.count, negative: p.negative }))} emptyText="本期没有舆情" />
          </div>
        </div>
        {c.daily.length > 0 && (
          <div className="mt-5 break-inside-avoid">
            <h3 className="mb-2 text-[13px] font-medium text-ink-2">每日口碑（好评向上、差评向下）</h3>
            <Waveform daily={c.daily} height={150} label={`${b.title} 每日口碑`} />
          </div>
        )}
      </Section>

      {b.scope === "all" && (
        <Section n={n++} title="各景区声量变化" hint={`共 ${c.projects.length} 个项目，按声量排序`}>
          {c.projects.length ? (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[620px] text-[14px]">
                <thead className="border-b border-line text-left text-[13px] text-ink-2">
                  <tr>
                    <th className="py-2 pr-3 font-medium">景区</th>
                    <th className="px-3 py-2 text-right font-medium">声量</th>
                    <th className="px-3 py-2 text-right font-medium">环比</th>
                    <th className="px-3 py-2 text-right font-medium">差评</th>
                    <th className="px-3 py-2 text-right font-medium">较上期</th>
                    <th className="px-3 py-2 text-right font-medium">高风险</th>
                    <th className="py-2 pl-3 text-right font-medium">平均分</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line">
                  {c.projects.map((p) => (
                    <tr key={p.projectId} className={cx("break-inside-avoid", !p.current.total && "text-ink-3")}>
                      <td className="py-2 pr-3">
                        <a href={`#/p/${p.projectId}`} className="inline-flex items-center gap-1.5 font-medium text-inherit no-underline hover:underline">
                          {p.current.highRisk > 0 && <TriangleAlert className="size-3.5 shrink-0 text-high" aria-label="有高风险舆情" />}
                          {p.name}
                        </a>
                      </td>
                      <td className="tnum px-3 py-2 text-right">{fmtNum(p.current.total)}</td>
                      <td className="px-3 py-2 text-right">
                        <Delta cur={p.current.total} prev={p.previous.total} kind="pct" good="none" />
                      </td>
                      <td className="tnum px-3 py-2 text-right">{fmtNum(p.current.negative)}</td>
                      <td className="px-3 py-2 text-right">
                        <Delta cur={p.current.negative} prev={p.previous.negative} kind="count" good="down" />
                      </td>
                      <td className="tnum px-3 py-2 text-right">{p.current.highRisk || "–"}</td>
                      <td className="tnum py-2 pl-3 text-right">{p.current.avgScore === null ? "–" : p.current.avgScore.toFixed(1)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <p className="text-ink-2">暂无项目。</p>
          )}
        </Section>
      )}

      <Section n={n++} title="核心负面事件 Top 3" hint={c.events.length ? "同一件事的转载、不同报道已合并" : undefined}>
        {c.events.length ? (
          <ol className="list-none space-y-4 p-0">
            {c.events.map((e, i) => (
              <li key={i} className="break-inside-avoid rounded-md border border-line p-4">
                <div className="flex items-start gap-3">
                  <span className="num grid size-7 shrink-0 place-items-center rounded-full border border-line-strong text-[14px] font-semibold">{i + 1}</span>
                  <div className="min-w-0 flex-1">
                    <h3 className="text-[16px] leading-snug font-semibold">{e.title}</h3>
                    <p className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[13px] text-ink-2">
                      {e.projectName && <span>{e.projectName}</span>}
                      <RiskTag risk={e.level} />
                      <span>相关内容 {e.count} 条</span>
                    </p>
                    {e.summary && <p className="mt-2 text-[14px] leading-relaxed">{e.summary}</p>}
                    {e.suggestion && (
                      <p className="mt-2.5 flex gap-2 rounded bg-sunken px-3 py-2 text-[14px] leading-relaxed">
                        <Lightbulb className="mt-0.5 size-4 shrink-0 text-mid" aria-hidden />
                        <span>
                          <span className="font-medium">建议：</span>
                          {e.suggestion}
                        </span>
                      </p>
                    )}
                    {e.refs.length > 0 && (
                      <ul className="mt-3 list-none space-y-1 p-0 text-[13px]">
                        {e.refs.map((r) => (
                          <li key={r.mentionId} className="flex flex-wrap gap-x-2">
                            <a href={r.url} target="_blank" rel="noreferrer noopener" className="min-w-0 text-ink underline-offset-2 hover:underline">
                              {r.title}
                            </a>
                            <span className="text-ink-3">
                              {r.source} · {fmtTime(r.publishedAt)}
                            </span>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                </div>
              </li>
            ))}
          </ol>
        ) : (
          <p className="flex items-center gap-2 text-ink-2">
            <CircleCheck className="size-4 text-ok" aria-hidden />
            本期没有负面事件。
          </p>
        )}
      </Section>

      <Section n={n++} title="高频槽点" hint={c.complaints.length ? `差评按类别归类，共 ${cur.negative} 条` : undefined}>
        {c.complaints.length ? (
          <ul className="list-none space-y-3.5 p-0">
            {c.complaints.map((x) => (
              <li key={x.category} className="break-inside-avoid">
                <div className="flex items-center gap-3">
                  <span className="w-20 shrink-0 truncate text-[14px] font-medium">{x.category}</span>
                  <span className="relative h-2.5 flex-1" aria-hidden>
                    <span className="absolute inset-y-0 left-0 rounded-r-[4px]" style={{ width: `${(x.count / maxComplaint) * 100}%`, background: "var(--c-neg)" }} />
                  </span>
                  <span className="w-40 shrink-0 text-right text-[13px] whitespace-nowrap">
                    <span className="tnum">
                      {x.count} 条 · {Math.round(x.share * 100)}%
                    </span>
                    <span className="ml-2 text-ink-3">
                      较上期 <Delta cur={x.count} prev={x.previous} kind="count" good="down" />
                    </span>
                  </span>
                </div>
                {x.points && <p className="mt-1 text-[13px] leading-relaxed text-ink-2 md:pl-[92px] print:pl-[92px]">{x.points}</p>}
              </li>
            ))}
          </ul>
        ) : (
          <p className="flex items-center gap-2 text-ink-2">
            <CircleCheck className="size-4 text-ok" aria-hidden />
            本期没有差评。
          </p>
        )}
      </Section>

      <Section n={n++} title="应对建议">
        {c.suggestions.length ? (
          <ol className="list-decimal space-y-2 pl-5 text-[15px] leading-relaxed">
            {c.suggestions.map((s, i) => (
              <li key={i}>{s}</li>
            ))}
          </ol>
        ) : (
          <p className="text-ink-2">本期没有需要特别处置的问题，保持日常监测即可。</p>
        )}
      </Section>

      <footer className="mt-8 space-y-1 border-t border-line pt-4 text-[12px] leading-relaxed text-ink-3">
        <p>数据说明：按内容发布时间统计，已剔除判为与项目无关和人工删除的内容；情感以人工校正为准，其次为 AI 研判。</p>
        {b.partial && <p>统计区间还没结束，数字会继续增加。</p>}
        {cur.pending > 0 && <p>统计区间内还有 {cur.pending} 条内容等待 AI 研判，相关数字可能变化，可以稍后重新生成。</p>}
        {c.aiError && <p>{c.aiError}</p>}
      </footer>
    </article>
  );
}

/* ------------------------------------------------------------------ *
 * 详情
 * ------------------------------------------------------------------ */

function PushDialog({ brief, open, onClose, onDone }: { brief: BriefView; open: boolean; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const channels = useApi<BriefChannelView[]>(open ? "/api/brief-channels" : null);
  const schedule = useApi<BriefSchedule>(open ? "/api/settings/brief" : null);
  const [picked, setPicked] = useState<Set<number>>(new Set());
  const [busy, setBusy] = useState(false);
  const list = channels.data ?? [];
  useEffect(() => {
    if (channels.data) setPicked(new Set(channels.data.filter((ch) => matchesChannel(ch, brief)).map((ch) => ch.id)));
  }, [channels.data, brief]);

  const push = async () => {
    setBusy(true);
    try {
      const r = await api.post<{ results: { channelName: string; ok: boolean; error: string | null }[] }>(`/api/briefs/${brief.id}/push`, { channelIds: [...picked] });
      const failed = r.results.filter((x) => !x.ok);
      if (failed.length) toast(`${failed.length} 个渠道推送失败：${failed.map((f) => `${f.channelName}（${f.error}）`).join("；")}`, "error");
      else toast(`已推送到 ${r.results.length} 个渠道`);
      onDone();
      onClose();
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="推送简报"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            取消
          </Button>
          <Button variant="primary" busy={busy} disabled={!picked.size} icon={<Send className="size-4" aria-hidden />} onClick={() => void push()}>
            推送{picked.size ? `到 ${picked.size} 个渠道` : ""}
          </Button>
        </>
      }
    >
      {!channels.data ? (
        channels.error ? <ErrorNote message={channels.error} /> : <Spinner />
      ) : !list.length ? (
        <Empty
          title="还没有推送渠道"
          action={
            <a href="#/settings/brief" className="inline-flex h-8 items-center rounded-md border border-line-strong px-3 text-[13px] font-medium text-ink no-underline hover:border-ink-3">
              去添加推送渠道
            </a>
          }
        >
          支持企业微信、钉钉、飞书群机器人和自定义 Webhook。
        </Empty>
      ) : (
        <div className="space-y-3">
          <p className="text-[13px] text-ink-2">默认勾选了推送规则匹配这份简报的渠道。群里收到的是要点版，完整内容通过链接查看。</p>
          <ul className="list-none space-y-1 p-0">
            {list.map((ch) => (
              <li key={ch.id}>
                <label className={cx("flex items-center gap-3 rounded px-2 py-1.5 hover:bg-sunken", !ch.enabled && "opacity-50")}>
                  <input
                    type="checkbox"
                    className="size-4 accent-[var(--c-btn)]"
                    disabled={!ch.enabled}
                    checked={picked.has(ch.id)}
                    onChange={(e) => {
                      const next = new Set(picked);
                      if (e.target.checked) next.add(ch.id);
                      else next.delete(ch.id);
                      setPicked(next);
                    }}
                  />
                  <span className="flex-1">
                    {ch.name}
                    <span className="ml-2 text-[12px] text-ink-3">{ch.enabled ? (matchesChannel(ch, brief) ? "符合推送规则" : "") : "已停用"}</span>
                  </span>
                </label>
              </li>
            ))}
          </ul>
          {schedule.data && !schedule.data.siteUrl && (
            <p className="rounded-md bg-sunken px-3 py-2 text-[13px] text-ink-2">
              还没有设置系统访问地址，群消息里不会带「查看完整简报」链接。
              <a href="#/settings/brief" className="ml-1 text-ink underline-offset-2 hover:underline">
                去设置
              </a>
            </p>
          )}
        </div>
      )}
    </Dialog>
  );
}

export function BriefDetail({ id }: { id: number }) {
  const toast = useToast();
  const brief = useApi<BriefView>(`/api/briefs/${id}`);
  const [pushing, setPushing] = useState(false);
  const [removing, setRemoving] = useState(false);
  const generating = brief.data?.status === "generating";
  useEffect(() => {
    if (!generating) return;
    const t = setInterval(() => void brief.reload(), 2_000);
    return () => clearInterval(t);
  }, [generating, brief.reload]);

  const b = brief.data;
  const back = b?.scope === "project" && b.projectId ? `#/p/${b.projectId}/briefs` : "#/briefs";
  const pushLog = useMemo(() => [...(b?.pushLog ?? [])].reverse(), [b?.pushLog]);
  if (!b) return brief.error ? <ErrorNote message={brief.error} onRetry={() => void brief.reload()} /> : <Spinner />;

  const copy = async (text: string, what: string) => {
    if (await copyText(text)) toast(what);
    else toast("浏览器不允许自动复制，请下载 Markdown 文件", "error");
  };
  const printPdf = () => {
    const prev = document.title;
    document.title = b.title;
    window.print();
    document.title = prev;
  };
  const regenerate = async () => {
    try {
      brief.setData(await api.post<BriefView>(`/api/briefs/${b.id}/regenerate`));
      toast("正在用最新数据重新生成");
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), "error");
    }
  };
  const remove = async () => {
    await api.del(`/api/briefs/${b.id}`);
    toast("简报已删除");
    navigate(back.slice(1));
  };
  const ready = b.status === "ready" && b.content;

  return (
    <div className="max-w-[980px] print:max-w-none">
      <div className="mb-4 flex flex-wrap items-center gap-2 print:hidden">
        <a href={back} className="mr-auto inline-flex items-center gap-1 text-[14px] text-ink-2 no-underline hover:text-ink">
          <ArrowLeft className="size-4" aria-hidden />
          {b.scope === "project" ? `${b.projectName ?? "项目"}的简报` : "全部简报"}
        </a>
        {ready && (
          <>
            <Button size="sm" icon={<Copy className="size-3.5" aria-hidden />} onClick={() => void copy(b.markdown, "已复制 Markdown，可以粘贴到文档或支持 Markdown 的编辑器")}>
              复制 Markdown
            </Button>
            <Button size="sm" icon={<ClipboardCopy className="size-3.5" aria-hidden />} onClick={() => void copy(b.text, "已复制纯文本，可以直接粘贴到微信")}>
              复制纯文本
            </Button>
            <a
              href={`/api/briefs/${b.id}/export.md`}
              className="inline-flex h-7 items-center gap-1.5 rounded-md border border-line-strong bg-panel px-2.5 text-[13px] font-medium text-ink no-underline hover:border-ink-3"
            >
              <Download className="size-3.5" aria-hidden />
              下载 Markdown
            </a>
            <Button size="sm" icon={<Printer className="size-3.5" aria-hidden />} title="在打印窗口里选择「另存为 PDF」" onClick={printPdf}>
              导出 PDF
            </Button>
            <Button size="sm" variant="primary" icon={<Send className="size-3.5" aria-hidden />} onClick={() => setPushing(true)}>
              推送
            </Button>
          </>
        )}
        {!generating && (
          <Button size="sm" variant="ghost" icon={<RefreshCw className="size-3.5" aria-hidden />} onClick={() => void regenerate()}>
            重新生成
          </Button>
        )}
        <Button size="sm" variant="ghost" aria-label="删除简报" title="删除简报" icon={<Trash2 className="size-3.5" aria-hidden />} onClick={() => setRemoving(true)} />
      </div>

      {generating && !b.content && (
        <Panel>
          <div className="flex flex-col items-start gap-2 py-6">
            <Spinner label="正在生成简报" />
            <p className="font-semibold">{b.title}</p>
            <p className="text-[13px] text-ink-2">正在统计声量与情感、归并负面事件，并由 AI 撰写态势和建议。通常需要几秒到半分钟，完成后自动显示。</p>
          </div>
        </Panel>
      )}
      {/* 重新生成：先留着旧内容（调暗），新的生成好了自动替换 */}
      {generating && b.content && (
        <div className="mb-3 rounded-md border border-line bg-sunken px-3 py-2 text-[13px] print:hidden">
          <Spinner label="正在用最新数据重新生成，完成后自动更新" />
        </div>
      )}
      {b.status === "failed" && (
        <div className="mb-4 space-y-3">
          {!b.content && <h1 className="text-[22px] font-bold">{b.title}</h1>}
          <ErrorNote message={`生成失败：${b.error ?? "未知原因"}`} onRetry={() => void regenerate()} />
        </div>
      )}
      {b.content && (
        <div className={cx(b.status !== "ready" && "opacity-60 transition-opacity")} aria-busy={generating}>
          <BriefDocument brief={b as BriefView & { content: BriefContent }} />
        </div>
      )}

      {ready && (
        <section className="mt-5 print:hidden" aria-labelledby="push-log">
          <h2 id="push-log" className="mb-2 text-[14px] font-semibold">
            推送记录
          </h2>
          {pushLog.length ? (
            <ul className="list-none divide-y divide-line rounded-lg border border-line bg-panel p-0 text-[13px]">
              {pushLog.map((r, i) => (
                <li key={`${r.at}-${i}`} className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 px-4 py-2">
                  <span className="tnum text-ink-3">{fmtTime(r.at)}</span>
                  <span className="font-medium">{r.channelName}</span>
                  {r.ok ? (
                    <span className="inline-flex items-center gap-1 text-ink-2">
                      <CircleCheck className="size-3.5 text-ok" aria-hidden />
                      成功
                    </span>
                  ) : (
                    <span className="inline-flex items-center gap-1 text-high">
                      <TriangleAlert className="size-3.5" aria-hidden />
                      {r.error}
                    </span>
                  )}
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-[13px] text-ink-3">{b.trigger === "schedule" ? "没有符合推送规则的渠道，这份简报没有推送。" : "还没有推送过。"}</p>
          )}
        </section>
      )}

      <PushDialog brief={b} open={pushing} onClose={() => setPushing(false)} onDone={() => void brief.reload()} />
      <Dialog
        open={removing}
        onClose={() => setRemoving(false)}
        title="删除简报"
        footer={
          <>
            <Button variant="ghost" onClick={() => setRemoving(false)}>
              取消
            </Button>
            <Button variant="danger" icon={<Trash2 className="size-4" aria-hidden />} onClick={() => void remove()}>
              删除
            </Button>
          </>
        }
      >
        <p>删除「{b.title}」？已经推送出去的消息不受影响。</p>
      </Dialog>
    </div>
  );
}
