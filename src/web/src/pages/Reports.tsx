/**
 * 报告中心：日报、周报、月报、专报（版式与以往的《西藏文旅舆情监测日报 / 周报 / 月报 / 专报》一致）。
 * 列表（按类型、状态、统计日期、关键词查询，勾选后批量下载 / 删除）+ 生成对话框 + 详情（网页预览、下载 Word / Excel、重新生成）
 * + 修改（报告信息和各段文字；表格只能去掉条目、改舆情概要）。
 */
import { useEffect, useMemo, useState } from "react";
import { ArrowDown, ArrowLeft, ArrowUp, Download, FileText, Pencil, Plus, RefreshCw, Trash2, Undo2 } from "lucide-react";
import type { BriefStatus, Paged, Platform, Region, ReportContent, ReportKind, ReportPatch, ReportRow, ReportSection, ReportSummary, ReportView } from "../../../shared/types.ts";
import { OPINION_LEVEL_TEXT, PLATFORM_LABEL, PLATFORMS, REGIONS, REPORT_KIND_TEXT } from "../../../shared/types.ts";
import { api, qs } from "../lib/api.ts";
import { useApi } from "../lib/hooks.ts";
import { fmtAgo, fmtNum, fmtTime, shiftDay, todayDay } from "../lib/format.ts";
import { navigate } from "../lib/router.ts";
import { loadTibetSettings } from "../lib/tibet.ts";
import { Button, Dialog, Empty, ErrorNote, Field, OriginLink, Panel, Segmented, Spinner, Toggle, cx, useToast } from "../ui.tsx";
import { Checkbox, FormItem, LinkButton, Pagination, SearchForm, TD, TH, Toolbar, useSelection } from "../components/AdminTable.tsx";
import { useProjects } from "../App.tsx";

const KINDS: ReportKind[] = ["daily", "weekly", "monthly", "special"];
/** 专报的平台：需求里列的小红书、抖音、微博、视频号、公众号、快手、媒体官网放在前面；默认全选（只统计官方媒体发布的，不会混进别的内容） */
const SPECIAL_PLATFORMS: Platform[] = [...new Set<Platform>(["xhs", "douyin", "weibo", "channels", "wechat", "kuaishou", "news", "paper", ...PLATFORMS])];
const DEFAULT_MEDIA = ["新华社", "人民日报", "中央广播电视总台", "西藏日报", "西藏广播电视台", "经济日报"];

/** 「全选」：全部勾上 / 全部取消；只勾了一部分时显示半选 */
function SelectAll<T extends string>({ all, selected, onChange }: { all: readonly T[]; selected: T[]; onChange: (v: T[]) => void }) {
  const n = all.filter((x) => selected.includes(x)).length;
  return (
    <label className="inline-flex items-center gap-1.5 text-[14px] font-medium">
      <input
        type="checkbox"
        checked={all.length > 0 && n === all.length}
        ref={(el) => {
          if (el) el.indeterminate = n > 0 && n < all.length;
        }}
        onChange={(e) => onChange(e.target.checked ? [...all] : [])}
      />
      全选
    </label>
  );
}

function rangeLabel(r: Pick<ReportSummary, "kind" | "startDay" | "endDay">): string {
  return r.startDay === r.endDay ? r.endDay : `${r.startDay} 至 ${r.endDay}`;
}

/* ------------------------------------------------------------------ *
 * 生成对话框
 * ------------------------------------------------------------------ */

function lastDayOfMonth(month: string): string {
  const [y, m] = month.split("-").map(Number) as [number, number];
  return shiftDay(`${m === 12 ? y + 1 : y}-${String(m === 12 ? 1 : m + 1).padStart(2, "0")}-01`, -1);
}

export function GenerateReportDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const toast = useToast();
  const { projects } = useProjects();
  const today = todayDay();
  const yesterday = shiftDay(today, -1);
  const [kind, setKind] = useState<ReportKind>("daily");
  const [day, setDay] = useState(yesterday);
  const [month, setMonth] = useState(today.slice(0, 7));
  const [start, setStart] = useState(`${today.slice(0, 4)}-01-01`);
  const [end, setEnd] = useState(yesterday);
  const [subject, setSubject] = useState("官方媒体发布西藏文旅");
  const [media, setMedia] = useState<string[]>(DEFAULT_MEDIA);
  const [allMedia, setAllMedia] = useState<string[]>(DEFAULT_MEDIA);
  const [platforms, setPlatforms] = useState<Platform[]>(SPECIAL_PLATFORMS);
  const [heavyOnly, setHeavyOnly] = useState(false);
  const [projectId, setProjectId] = useState<string>("");
  const [issueNo, setIssueNo] = useState("");
  const [nextIssue, setNextIssue] = useState<Record<ReportKind, number> | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setError(null);
    setIssueNo("");
    loadTibetSettings(true).then(
      (r) => {
        setNextIssue(r.settings.report.issueNext);
        setAllMedia(r.settings.media.filter((m) => m.enabled).map((m) => m.name));
      },
      () => undefined,
    );
  }, [open]);

  const range =
    kind === "daily"
      ? `统计 ${day} 00:00:00 ~ 23:59:59，对比前一日`
      : kind === "weekly"
        ? `统计 ${shiftDay(day, -6)} 至 ${day}（7 天），对比上一周`
        : kind === "monthly"
          ? `统计 ${month}-01 至 ${lastDayOfMonth(month) > today ? today : lastDayOfMonth(month)}，对比上月`
          : `统计 ${start} 至 ${end}，只统计所选官方媒体发布的稿件`;

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      const body: Record<string, unknown> = { kind, issueNo: issueNo ? Number(issueNo) : undefined, projectIds: projectId ? [Number(projectId)] : undefined };
      if (kind === "monthly") body.endDay = lastDayOfMonth(month) > today ? today : lastDayOfMonth(month);
      else if (kind === "special") Object.assign(body, { startDay: start, endDay: end, subject, media, platforms, heavyOnly });
      else body.endDay = day;
      const v = await api.post<ReportView>("/api/reports", body);
      toast("开始生成：统计数据并撰写分析，通常几十秒");
      onClose();
      navigate(`/reports/${v.id}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const toggle = <T,>(list: T[], v: T, on: boolean) => (on ? [...new Set([...list, v])] : list.filter((x) => x !== v));

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="生成报告"
      width={640}
      footer={
        <>
          <Button onClick={onClose}>取消</Button>
          <Button variant="primary" busy={busy} onClick={() => void submit()} disabled={kind === "special" && (!media.length || start > end)}>
            生成
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <Segmented label="报告类型" value={kind} onChange={setKind} options={KINDS.map((k) => ({ value: k, label: REPORT_KIND_TEXT[k] }))} />
        {kind === "daily" || kind === "weekly" ? (
          <Field label={kind === "daily" ? "日期" : "截止日期（含）"}>
            <input type="date" className="field" value={day} max={today} onChange={(e) => setDay(e.target.value)} />
          </Field>
        ) : kind === "monthly" ? (
          <Field label="月份">
            <input type="month" className="field" value={month} max={today.slice(0, 7)} onChange={(e) => setMonth(e.target.value)} />
          </Field>
        ) : (
          <>
            <div className="grid grid-cols-2 gap-3">
              <Field label="开始日期">
                <input type="date" className="field" value={start} max={end} onChange={(e) => setStart(e.target.value)} />
              </Field>
              <Field label="结束日期（含）">
                <input type="date" className="field" value={end} max={today} onChange={(e) => setEnd(e.target.value)} />
              </Field>
            </div>
            <Field label="专报主题" hint="用于导语「捕获“……”相关舆情有效信息」和附件标题">
              <input className="field" value={subject} onChange={(e) => setSubject(e.target.value)} />
            </Field>
            <Field label="发布媒体" group hint="在「西藏专项设置 → 官方媒体」里增删媒体、补充账号名和网站">
              <div className="flex flex-wrap gap-x-4 gap-y-1.5">
                <SelectAll all={allMedia} selected={media} onChange={setMedia} />
                {allMedia.map((m) => (
                  <label key={m} className="inline-flex items-center gap-1.5 text-[14px]">
                    <input type="checkbox" checked={media.includes(m)} onChange={(e) => setMedia((l) => toggle(l, m, e.target.checked))} />
                    {m}
                  </label>
                ))}
              </div>
            </Field>
            <Field label="平台" group hint="新闻 = 媒体官网；数字报 = 报纸电子版">
              <div className="flex flex-wrap gap-x-4 gap-y-1.5">
                <SelectAll all={SPECIAL_PLATFORMS} selected={platforms} onChange={setPlatforms} />
                {SPECIAL_PLATFORMS.map((p) => (
                  <label key={p} className="inline-flex items-center gap-1.5 text-[14px]">
                    <input type="checkbox" checked={platforms.includes(p)} onChange={(e) => setPlatforms((l) => toggle(l, p, e.target.checked))} />
                    {PLATFORM_LABEL[p]}
                  </label>
                ))}
              </div>
            </Field>
            <label className="flex items-center gap-3 text-[14px]">
              <Toggle checked={heavyOnly} onChange={setHeavyOnly} label="只统计重磅稿件" />
              只统计重磅稿件
            </label>
          </>
        )}
        <div className="grid grid-cols-2 gap-3">
          <Field label="统计范围">
            <select className="field" value={projectId} onChange={(e) => setProjectId(e.target.value)}>
              <option value="">按专项设置（默认全部项目）</option>
              {projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </Field>
          <Field label="期号" hint="留空按设置自动编号">
            <input className="field" inputMode="numeric" value={issueNo} placeholder={nextIssue ? `第 ${nextIssue[kind]} 期` : "自动"} onChange={(e) => setIssueNo(e.target.value.replace(/\D/g, ""))} />
          </Field>
        </div>
        <p className="text-[13px] text-ink-2">{range}</p>
        {error && <ErrorNote message={error} />}
      </div>
    </Dialog>
  );
}

/* ------------------------------------------------------------------ *
 * 列表：查询、批量下载、批量删除
 * ------------------------------------------------------------------ */

type ListFilters = { kind: ReportKind | ""; status: BriefStatus | ""; from: string; to: string; q: string };
const NO_FILTERS: ListFilters = { kind: "", status: "", from: "", to: "", q: "" };
const STATUS_TEXT: Record<BriefStatus, string> = { generating: "生成中…", ready: "已生成", failed: "生成失败" };
type ZipFormats = "docx" | "xlsx" | "docx,xlsx";

/** 批量下载：服务端把选中的报告打成 ZIP（没生成好的跳过）；用 fetch 下载，出错时能提示原因而不是打开一页报错 */
async function downloadZip(ids: number[], formats: ZipFormats): Promise<{ count: number; skipped: number }> {
  const res = await fetch(`/api/reports/export.zip${qs({ ids: ids.join(","), formats })}`, { credentials: "same-origin" });
  if (!res.ok) {
    const data = (await res.json().catch(() => null)) as { error?: string } | null;
    throw new Error(data?.error ?? `下载失败（HTTP ${res.status}）`);
  }
  const blob = await res.blob();
  const name = decodeURIComponent(/filename\*=UTF-8''([^;]+)/i.exec(res.headers.get("content-disposition") ?? "")?.[1] ?? "") || "西藏文旅舆情报告.zip";
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
  return { count: Number(res.headers.get("x-report-count") ?? 0), skipped: Number(res.headers.get("x-report-skipped") ?? 0) };
}

const linkCls = "rounded px-1 text-[13px] text-ink-2 underline-offset-2 hover:text-ink hover:underline";

export function ReportsPage() {
  const toast = useToast();
  const [draft, setDraft] = useState<ListFilters>(NO_FILTERS);
  const [applied, setApplied] = useState<ListFilters>(NO_FILTERS);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(20);
  const [open, setOpen] = useState(false);
  const [toDelete, setToDelete] = useState<ReportSummary[] | null>(null);
  const [busy, setBusy] = useState(false);
  const list = useApi<Paged<ReportSummary>>(`/api/reports${qs({ ...applied, page, pageSize })}`);
  const items = useMemo(() => list.data?.items ?? [], [list.data]);
  const pageIds = useMemo(() => items.map((r) => r.id), [items]);
  const sel = useSelection(pageIds);
  const chosen = items.filter((r) => sel.selected.has(r.id));
  const ready = chosen.filter((r) => r.status === "ready");
  const filtered = JSON.stringify(applied) !== JSON.stringify(NO_FILTERS);

  useEffect(() => sel.clear(), [applied, page, pageSize]); // eslint-disable-line react-hooks/exhaustive-deps
  // 删光了最后一页：退回上一页
  useEffect(() => {
    if (list.data && !list.data.items.length && page > 1) setPage((p) => p - 1);
  }, [list.data, page]);
  const generating = items.some((r) => r.status === "generating");
  useEffect(() => {
    if (!generating) return;
    const t = setInterval(() => void list.reload(), 3_000);
    return () => clearInterval(t);
  }, [generating, list.reload]);

  const set = (k: keyof ListFilters, v: string) => setDraft((d) => ({ ...d, [k]: v }));
  const search = () => {
    setApplied(draft);
    setPage(1);
  };
  const reset = () => {
    setDraft(NO_FILTERS);
    setApplied(NO_FILTERS);
    setPage(1);
  };

  const download = async (formats: ZipFormats) => {
    if (!ready.length) return;
    setBusy(true);
    try {
      const r = await downloadZip(
        ready.map((x) => x.id),
        formats,
      );
      const skipped = chosen.length - ready.length + r.skipped;
      toast(`已打包 ${r.count} 份报告${skipped ? `，${skipped} 份还没生成好，已跳过` : ""}`);
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setBusy(false);
    }
  };

  const remove = async (rows: ReportSummary[]) => {
    setToDelete(null);
    setBusy(true);
    try {
      const r = await api.post<{ deleted: number }>("/api/reports/batch-delete", { ids: rows.map((x) => x.id) });
      toast(`已删除 ${r.deleted} 份报告`);
      sel.clear();
      await list.reload();
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="max-w-[1240px]">
      <header className="mb-4">
        <h1 className="text-[26px] font-bold">报告中心</h1>
        <p className="mt-1.5 max-w-[66em] text-ink-2">
          按以往的《西藏文旅舆情监测日报 / 周报 / 月报 / 专报》版式生成报告：数字由系统统计，分析研判由 AI 撰写（没配 AI 时按规则生成），生成后可以修改文字，下载 Word 和 Excel（全部明细、阅读量、互动量、原文链接），勾选多份可以打包下载。
        </p>
      </header>

      <SearchForm onSearch={search} onReset={reset}>
        <FormItem label="类型" width="w-28">
          <select className="field !py-1 text-[13px]" value={draft.kind} onChange={(e) => set("kind", e.target.value)}>
            <option value="">全部</option>
            {KINDS.map((k) => (
              <option key={k} value={k}>
                {REPORT_KIND_TEXT[k]}
              </option>
            ))}
          </select>
        </FormItem>
        <FormItem label="状态" width="w-28">
          <select className="field !py-1 text-[13px]" value={draft.status} onChange={(e) => set("status", e.target.value)}>
            <option value="">全部</option>
            <option value="ready">已生成</option>
            <option value="generating">生成中</option>
            <option value="failed">生成失败</option>
          </select>
        </FormItem>
        <div className="flex items-center gap-2 text-[13px]">
          <span className="shrink-0 text-ink-2">统计日期</span>
          <input type="date" aria-label="统计日期从" className="field !w-36 !py-1 text-[13px]" value={draft.from} max={draft.to || undefined} onChange={(e) => set("from", e.target.value)} />
          <span className="text-ink-3">至</span>
          <input type="date" aria-label="统计日期到" className="field !w-36 !py-1 text-[13px]" value={draft.to} min={draft.from || undefined} onChange={(e) => set("to", e.target.value)} />
        </div>
        <FormItem label="关键词" width="w-44">
          <input className="field !py-1 text-[13px]" value={draft.q} onChange={(e) => set("q", e.target.value)} placeholder="标题或期号，如 第12期" />
        </FormItem>
      </SearchForm>

      <section aria-label="报告列表" className="rounded-lg border border-line bg-panel">
        <Toolbar selected={sel.ids.length} onRefresh={() => void list.reload()} loading={list.loading}>
          <Button size="sm" variant="primary" icon={<FileText className="size-3.5" aria-hidden />} onClick={() => setOpen(true)}>
            生成报告
          </Button>
          <select
            aria-label="打包下载选中的报告"
            title={chosen.length && !ready.length ? "选中的报告还没生成好" : "把选中的报告打包成一个 ZIP 下载"}
            disabled={!ready.length || busy}
            className="field !h-7 !w-auto !py-0 text-[13px] disabled:opacity-50"
            value=""
            onChange={(e) => e.target.value && void download(e.target.value as ZipFormats)}
          >
            <option value="">批量下载…</option>
            <option value="docx">Word</option>
            <option value="xlsx">Excel（明细）</option>
            <option value="docx,xlsx">Word 和 Excel</option>
          </select>
          <Button size="sm" variant="danger" disabled={!chosen.length || busy} icon={<Trash2 className="size-3.5" aria-hidden />} onClick={() => setToDelete(chosen)}>
            删除
          </Button>
        </Toolbar>

        {list.error && (
          <div className="p-4">
            <ErrorNote message={list.error} onRetry={() => void list.reload()} />
          </div>
        )}
        {!list.data && !list.error && (
          <div className="p-4">
            <Spinner />
          </div>
        )}
        {list.data && !items.length && (
          <div className="px-4">
            {filtered ? (
              <Empty title="没有符合条件的报告" action={<Button onClick={reset}>清空条件</Button>}>
                换个关键词，或者放宽统计日期。
              </Empty>
            ) : (
              <Empty title="还没有报告" action={<Button onClick={() => setOpen(true)}>生成第一份</Button>}>
                日报统计某一天，周报统计截至某天的 7 天，月报统计一个自然月，专报按自选时间段统计官方媒体发布的稿件。
              </Empty>
            )}
          </div>
        )}
        {items.length > 0 && (
          <div className={cx("overflow-x-auto", list.loading && "opacity-60")}>
            <table className="w-full min-w-[980px] text-[14px]">
              <thead className="bg-sunken">
                <tr>
                  <th className="w-10 px-3 py-2">
                    <Checkbox label="选中本页全部" checked={sel.allOnPage} indeterminate={sel.someOnPage} onChange={sel.toggleAll} />
                  </th>
                  <th className={TH}>类型</th>
                  <th className={TH}>标题</th>
                  <th className={TH}>统计区间</th>
                  <th className={cx(TH, "text-right")}>条数</th>
                  <th className={TH}>状态</th>
                  <th className={TH}>操作</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {items.map((r) => (
                  <tr key={r.id} className="hover:bg-sunken/60">
                    <td className="px-3 py-2.5 align-top">
                      <Checkbox label={`选中「${r.title}」`} checked={sel.selected.has(r.id)} onChange={(v) => sel.toggle(r.id, v)} />
                    </td>
                    <td className={TD}>
                      <span className="rounded bg-sign-wash px-1.5 py-0.5 text-[13px] whitespace-nowrap">{REPORT_KIND_TEXT[r.kind]}</span>
                    </td>
                    <td className={TD}>
                      <a href={`#/reports/${r.id}`} className="font-medium text-ink no-underline hover:underline">
                        {r.title}
                      </a>
                      <div className="mt-0.5 text-[12px] text-ink-3">
                        第 {r.issueNo} 期{r.params.scheduled ? " · 定时生成" : ""}
                        {r.editedAt && ` · 手工修改于 ${fmtTime(r.editedAt)}`}
                      </div>
                    </td>
                    <td className={cx(TD, "tnum text-[13px] whitespace-nowrap text-ink-2")}>{rangeLabel(r)}</td>
                    <td className={cx(TD, "tnum text-right text-[13px] whitespace-nowrap")}>
                      {r.counts ? (
                        <>
                          共 {fmtNum(r.counts.total)}
                          <div className="text-ink-3">负面 {fmtNum(r.counts.negative)}</div>
                        </>
                      ) : (
                        <span className="text-ink-3">–</span>
                      )}
                    </td>
                    <td className={cx(TD, "text-[13px] whitespace-nowrap")}>
                      <span className={r.status === "failed" ? "text-high" : r.status === "generating" ? "text-ink-2" : "text-ink"}>{STATUS_TEXT[r.status]}</span>
                      <div className="max-w-[14em] truncate text-[12px] text-ink-3" title={r.status === "failed" ? (r.error ?? undefined) : undefined}>
                        {r.status === "failed" ? r.error ?? "" : fmtAgo(r.finishedAt ?? r.createdAt)}
                      </div>
                    </td>
                    <td className={cx(TD, "whitespace-nowrap")}>
                      <a href={`#/reports/${r.id}`} className={linkCls}>
                        查看
                      </a>
                      {r.status === "ready" && (
                        <>
                          <a href={`#/reports/${r.id}/edit`} className={linkCls}>
                            修改
                          </a>
                          <a href={`/api/reports/${r.id}/export.docx`} className={linkCls} title="下载 Word">
                            Word
                          </a>
                        </>
                      )}
                      <LinkButton danger disabled={busy} onClick={() => setToDelete([r])}>
                        删除
                      </LinkButton>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {list.data && list.data.total > 0 && (
          <div className="border-t border-line">
            <Pagination
              page={page}
              pageSize={list.data.pageSize}
              total={list.data.total}
              onPage={setPage}
              onPageSize={(n) => {
                setPageSize(n);
                setPage(1);
              }}
            />
          </div>
        )}
      </section>

      <GenerateReportDialog open={open} onClose={() => setOpen(false)} />
      <Dialog
        open={toDelete !== null}
        onClose={() => setToDelete(null)}
        title={toDelete && toDelete.length === 1 ? "删除这份报告？" : `删除选中的 ${toDelete?.length ?? 0} 份报告？`}
        footer={
          <>
            <Button variant="ghost" onClick={() => setToDelete(null)}>
              取消
            </Button>
            <Button variant="danger" onClick={() => toDelete && void remove(toDelete)}>
              删除
            </Button>
          </>
        }
      >
        <p className="text-ink-2">
          {toDelete && toDelete.length === 1 ? `「${toDelete[0]!.title}」` : "选中的报告"}删除后不能恢复。期号不会回退，下一份报告照常往后编号。
        </p>
      </Dialog>
    </div>
  );
}

/* ------------------------------------------------------------------ *
 * 详情：网页预览（和 Word 同样的结构）
 * ------------------------------------------------------------------ */

const CN = ["一", "二", "三", "四", "五", "六", "七", "八", "九", "十"];

function RowsTable({ rows, cols, tag = false }: { rows: ReportRow[]; cols: ("time" | "account" | "reads" | "inter" | "shares" | "comments" | "level")[]; tag?: boolean }) {
  if (!rows.length) return <p className="text-[14px] text-ink-3">无。</p>;
  const head: Record<string, string> = { time: "发布时间", account: "发布账号", reads: "浏览量", inter: "互动量", shares: "转发量", comments: "评论量", level: "等级" };
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[760px] border-collapse text-[13px]">
        <thead>
          <tr className="bg-sunken">
            <th className="border border-line px-2 py-1.5">序号</th>
            <th className="border border-line px-2 py-1.5 text-left">标题</th>
            {cols.map((c) => (
              <th key={c} className="border border-line px-2 py-1.5 whitespace-nowrap">
                {head[c]}
              </th>
            ))}
            <th className="border border-line px-2 py-1.5 text-left">舆情概要</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={r.mentionId}>
              <td className="tnum border border-line px-2 py-1.5 text-center">{i + 1}</td>
              <td className="border border-line px-2 py-1.5">
                <OriginLink url={r.url} className="text-ink underline-offset-2 hover:underline">
                  {tag && r.tag ? `（${r.tag}）` : ""}
                  {r.title}
                </OriginLink>
              </td>
              {cols.map((c) => (
                <td key={c} className="tnum border border-line px-2 py-1.5 text-center whitespace-nowrap">
                  {c === "time"
                    ? r.publishedAt.slice(0, 10)
                    : c === "account"
                      ? r.source
                      : c === "reads"
                        ? fmtNum(r.spread.reads)
                        : c === "inter"
                          ? fmtNum(r.spread.interactions)
                          : c === "shares"
                            ? fmtNum(r.spread.shares || r.spread.reprints)
                            : c === "comments"
                              ? fmtNum(r.spread.comments)
                              : r.level
                                ? OPINION_LEVEL_TEXT[r.level]
                                : "–"}
                </td>
              ))}
              <td className="border border-line px-2 py-1.5 text-ink-2">
                {r.summary || "—"}
                <span className="text-ink-3">（{PLATFORM_LABEL[r.platform]}）</span>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

const H1 = ({ children }: { children: React.ReactNode }) => <h2 className="mt-6 mb-2 text-[17px] font-bold">{children}</h2>;
const H2 = ({ children }: { children: React.ReactNode }) => <h3 className="mt-3 mb-1 text-[15px] font-semibold">{children}</h3>;
const Para = ({ text }: { text: string }) => (
  <>
    {text
      .split(/\n+/)
      .filter(Boolean)
      .map((t, i) => (
        <p key={i} className="my-1.5 indent-8 leading-[1.9]">
          {t}
        </p>
      ))}
  </>
);

function ReportBody({ c }: { c: ReportContent }) {
  let n = 0;
  const sec = (t: string) => <H1 key={t}>{`${CN[n++]}、${t}`}</H1>;
  return (
    <article className="text-[15px] text-ink">
      <div className="mb-5 border-b-[3px] border-[#c00000] pb-3 text-center">
        <p className="text-left text-[14px] font-semibold">内部资料</p>
        <p className="mt-2 text-[34px] leading-tight font-bold tracking-wide text-[#c00000]">西藏文旅舆情</p>
        <p className="text-[34px] leading-tight font-bold tracking-wide text-[#c00000]">{{ daily: "监测日报", weekly: "监测周报", monthly: "监测月报", special: "监测专报" }[c.kind]}</p>
        <p className="mt-2">（第{c.issueNo}期）</p>
        <p className="mt-1 text-[14px]">
          {c.org}　　　　{c.issueDay}
        </p>
      </div>
      <Para text={c.lead} />
      {c.kind !== "special" && c.overview.map((t, i) => <Para key={i} text={t} />)}
      {c.kind === "daily" || c.kind === "weekly" ? (
        <>
          {sec("负面舆情top")}
          <RowsTable rows={c.negatives} cols={c.kind === "daily" ? ["inter", "shares", "reads", "level"] : ["time", "inter", "shares", "comments", "level"]} tag />
          {c.kind === "daily" && c.quietRegions.length > 0 && <p className="mt-1.5 text-[13px] text-ink-2">{c.quietRegions.join("、")}：无本地新发文旅相关舆情信息。</p>}
          {sec("正面舆情top")}
          <RowsTable rows={c.positives} cols={c.kind === "daily" ? ["inter", "shares", "reads"] : ["time", "reads", "shares", "comments"]} />
          {c.notices.length > 0 && (
            <>
              {sec("政务舆情")}
              <RowsTable rows={c.notices} cols={["time", "reads", "shares", "comments"]} />
            </>
          )}
          {c.topic && (
            <>
              {sec(c.topic.name)}
              <Para text={c.topic.text} />
              {c.topic.rows.length > 0 && <RowsTable rows={c.topic.rows} cols={["inter", "shares", "reads"]} tag />}
            </>
          )}
          {sec("重点舆情问题分析")}
          {c.analysis.length ? (
            c.analysis.map((a, i) => (
              <div key={i}>
                <H2>{/^[（(]/.test(a.heading) ? a.heading : `（${CN[i]}）${a.heading}`}</H2>
                <Para text={a.body} />
              </div>
            ))
          ) : (
            <Para text="本期无需重点分析的负面舆情。" />
          )}
          {c.kind === "daily" ? (
            <>
              {sec("综合风险研判预判")}
              {c.risks.map((r) => (
                <div key={r.heading}>
                  <H2>{r.heading}</H2>
                  <Para text={r.body} />
                </div>
              ))}
            </>
          ) : (
            <>
              {sec("总结与建议")}
              <H2>（一）整体舆情态势</H2>
              {c.risks.map((r) => (
                <Para key={r.heading} text={r.body} />
              ))}
              <H2>（二）工作建议</H2>
              {c.suggestions.map((s, i) => (
                <Para key={i} text={`${s.heading}${s.body}`} />
              ))}
            </>
          )}
        </>
      ) : c.kind === "monthly" ? (
        <>
          {sec("分区域负面舆情热点梳理")}
          {c.regionHotspots.map((h, i) => (
            <div key={h.region}>
              <H2>{`（${CN[i]}）${h.region === "阿里" ? "阿里地区" : `${h.region}市`}`}</H2>
              {h.points.map((p, k) => (
                <Para key={k} text={`${k + 1}.${p}`} />
              ))}
            </div>
          ))}
          {sec("负面舆情归类分析")}
          {c.analysis.map((a, i) => (
            <div key={i}>
              <H2>{/^[（(]/.test(a.heading) ? a.heading : `（${CN[i]}）${a.heading}`}</H2>
              <Para text={a.body} />
            </div>
          ))}
          {sec("本月舆情传播特征研判")}
          {c.features.map((f, i) => (
            <Para key={i} text={`${i + 1}.${f}`} />
          ))}
          {sec("风险综合研判")}
          {c.risks.map((r) => (
            <Para key={r.heading} text={`${r.heading}：${r.body}`} />
          ))}
          {sec("工作建议")}
          {c.suggestions.map((s, i) => (
            <Para key={i} text={`${s.heading}${s.body}`} />
          ))}
        </>
      ) : (
        <>
          <H2>1.总体态势</H2>
          {c.overview.map((t, i) => (
            <Para key={i} text={t} />
          ))}
          <H2>2.1 正面舆情列表</H2>
          <RowsTable rows={c.positives} cols={["account", "inter", "shares", "reads"]} />
          <H2>2.2 负面舆情列表</H2>
          <RowsTable rows={c.negatives} cols={["account", "inter", "shares", "reads"]} />
          <H2>2.3–2.4 分析</H2>
          {c.analysis.map((a, i) => (
            <Para key={i} text={`${a.heading}：${a.body}`} />
          ))}
          <H2>3.舆情研判</H2>
          {c.risks.map((r) => (
            <Para key={r.heading} text={`${r.heading}：${r.body}`} />
          ))}
          <H2>4.工作建议</H2>
          {c.suggestions.map((s, i) => (
            <Para key={i} text={`4.${i + 1} ${s.heading}${s.body}`} />
          ))}
          <H1>附件：稿件明细（{c.rows.length} 条，Word / Excel 里有完整表格）</H1>
          <div className="overflow-x-auto">
            <table className="w-full min-w-[980px] border-collapse text-[12px]">
              <thead>
                <tr className="bg-sunken">
                  {["序号", "发布媒体", "平台", "稿件标题", "刊播时间", "体裁", "阅读量", "转载（转发）", "互动量", "重磅"].map((h) => (
                    <th key={h} className="border border-line px-1.5 py-1 whitespace-nowrap">
                      {h}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {c.rows.slice(0, 300).map((r, i) => (
                  <tr key={r.mentionId}>
                    <td className="tnum border border-line px-1.5 py-1 text-center">{i + 1}</td>
                    <td className="border border-line px-1.5 py-1 whitespace-nowrap">{r.media ?? r.source}</td>
                    <td className="border border-line px-1.5 py-1 whitespace-nowrap">{PLATFORM_LABEL[r.platform]}</td>
                    <td className="border border-line px-1.5 py-1">
                      <OriginLink url={r.url} className="text-ink underline-offset-2 hover:underline">
                        {r.title}
                      </OriginLink>
                    </td>
                    <td className="tnum border border-line px-1.5 py-1 whitespace-nowrap">{r.publishedAt.slice(0, 10)}</td>
                    <td className="border border-line px-1.5 py-1 text-center">{r.genre ?? "—"}</td>
                    <td className="tnum border border-line px-1.5 py-1 text-right">{fmtNum(r.spread.reads)}</td>
                    <td className="tnum border border-line px-1.5 py-1 text-right">{fmtNum(r.spread.shares || r.spread.reprints)}</td>
                    <td className="tnum border border-line px-1.5 py-1 text-right">{fmtNum(r.spread.interactions)}</td>
                    <td className="border border-line px-1.5 py-1 text-center">{r.heavy ? "是" : "否"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {c.rows.length > 300 && <p className="mt-1 text-[13px] text-ink-3">网页只显示前 300 条，完整明细请下载 Word 或 Excel。</p>}
          </div>
        </>
      )}
      <div className="mt-8 border-y border-ink py-1.5 text-[14px]">
        报送：{c.recipients}
      </div>
      <p className="mt-1 text-center text-[14px]">
        {c.org}　　　　{c.issueDay}印发
      </p>
    </article>
  );
}

export function ReportDetail({ id }: { id: number }) {
  const toast = useToast();
  const r = useApi<ReportView>(`/api/reports/${id}`);
  const [busy, setBusy] = useState(false);
  const generating = r.data?.status === "generating";
  useEffect(() => {
    if (!generating) return;
    const t = setInterval(() => void r.reload(), 2_500);
    return () => clearInterval(t);
  }, [generating, r.reload]);
  const c = r.data?.content ?? null;
  const counts = useMemo(() => c?.counts, [c]);
  if (r.error) return <ErrorNote message={r.error} onRetry={() => void r.reload()} />;
  if (!r.data) return <Spinner />;
  const v = r.data;
  const regenerate = async () => {
    if (v.editedAt && !confirm("这份报告手工修改过。重新生成会按最新的数据整份重写，修改的内容会丢失（期号和标题保留）。继续？")) return;
    setBusy(true);
    try {
      await api.post(`/api/reports/${id}/regenerate`);
      toast("重新生成中");
      await r.reload();
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setBusy(false);
    }
  };
  const remove = async () => {
    if (!confirm("删除这份报告？删除后不能恢复。")) return;
    try {
      await api.del(`/api/reports/${id}`);
      navigate("/reports");
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), "error");
    }
  };
  return (
    <div className="max-w-[980px]">
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <Button size="sm" variant="ghost" icon={<ArrowLeft className="size-3.5" aria-hidden />} onClick={() => navigate("/reports")}>
          报告列表
        </Button>
        <span className="flex-1" />
        {v.status === "ready" && (
          <>
            <a href={`/api/reports/${id}/export.docx`} className="inline-flex h-8 items-center gap-1.5 rounded-md bg-btn px-3 text-[13px] font-medium text-btn-ink no-underline hover:bg-btn-2">
              <Download className="size-3.5" aria-hidden />
              下载 Word
            </a>
            <a href={`/api/reports/${id}/export.xlsx`} className="inline-flex h-8 items-center gap-1.5 rounded-md border border-line-strong bg-panel px-3 text-[13px] font-medium text-ink no-underline hover:border-ink-3">
              <Download className="size-3.5" aria-hidden />
              下载 Excel（明细）
            </a>
            <Button size="sm" icon={<Pencil className="size-3.5" aria-hidden />} onClick={() => navigate(`/reports/${id}/edit`)} title="修改报告信息和各段文字；表格可以删除条目、改舆情概要">
              修改
            </Button>
          </>
        )}
        <Button size="sm" busy={busy} disabled={generating} icon={<RefreshCw className="size-3.5" aria-hidden />} onClick={() => void regenerate()} title="用最新的数据和研判结果重新生成（期号不变）">
          重新生成
        </Button>
        <Button size="sm" variant="danger" icon={<Trash2 className="size-3.5" aria-hidden />} onClick={() => void remove()}>
          删除
        </Button>
      </div>
      <Panel>
        {generating && <Spinner label="正在统计数据、撰写分析……" />}
        {v.status === "failed" && <ErrorNote message={`生成失败：${v.error ?? "未知错误"}`} />}
        {c && (
          <>
            {c.aiError && <p className="mb-3 rounded-md bg-sunken px-3 py-2 text-[13px] text-ink-2">{c.aiError}</p>}
            {counts && (
              <p className="mb-4 text-[13px] text-ink-3">
                {REPORT_KIND_TEXT[v.kind]} · {c.rangeText} · 共 {fmtNum(counts.total)} 条（正面 {fmtNum(counts.positive)}、中性 {fmtNum(counts.neutral + counts.pending)}、负面 {fmtNum(counts.negative)}）
                {v.aiModel ? ` · 分析由 ${v.aiModel} 撰写` : " · 分析按规则生成"}
                {v.editedAt && ` · 手工修改于 ${fmtTime(v.editedAt)}`}
              </p>
            )}
            <ReportBody c={c} />
          </>
        )}
      </Panel>
    </div>
  );
}

/* ------------------------------------------------------------------ *
 * 修改报告：报告信息和各段文字；表格只能删除条目、改舆情概要（标题、传播数据、原文链接来自系统，保证可核验）
 * ------------------------------------------------------------------ */

type RowDraft = { mentionId: number; title: string; url: string; tag: string | null; platform: Platform; summary: string };
type EditForm = {
  title: string;
  issueNo: string;
  org: string;
  recipients: string;
  issueDay: string;
  lead: string;
  /** 一行一段 */
  overview: string;
  topicName: string;
  topicText: string;
  topicRows: RowDraft[];
  analysis: ReportSection[];
  risks: ReportSection[];
  suggestions: ReportSection[];
  /** 一行一条 */
  features: string;
  hotspots: { region: Region; points: string }[];
  negatives: RowDraft[];
  positives: RowDraft[];
  notices: RowDraft[];
};

const rowDraft = (r: ReportRow): RowDraft => ({ mentionId: r.mentionId, title: r.title, url: r.url, tag: r.tag, platform: r.platform, summary: r.summary });
const lines = (s: string) =>
  s
    .split("\n")
    .map((t) => t.trim())
    .filter(Boolean);

function formOf(v: ReportView, c: ReportContent): EditForm {
  // 月报的分区域热点：先按报告里的顺序，再补上没有热点的地市（填了就加进去，清空的去掉）
  const regions = [...c.regionHotspots.map((h) => h.region), ...REGIONS.filter((r) => !c.regionHotspots.some((h) => h.region === r))];
  return {
    title: v.title,
    issueNo: String(v.issueNo),
    org: c.org,
    recipients: c.recipients,
    issueDay: c.issueDay,
    lead: c.lead,
    overview: c.overview.join("\n"),
    topicName: c.topic?.name ?? "",
    topicText: c.topic?.text ?? "",
    topicRows: (c.topic?.rows ?? []).map(rowDraft),
    analysis: c.analysis.map((s) => ({ ...s })),
    risks: c.risks.map((s) => ({ ...s })),
    suggestions: c.suggestions.map((s) => ({ ...s })),
    features: c.features.join("\n"),
    hotspots: regions.map((region) => ({ region, points: (c.regionHotspots.find((h) => h.region === region)?.points ?? []).join("\n") })),
    negatives: c.negatives.map(rowDraft),
    positives: c.positives.map(rowDraft),
    notices: c.notices.map(rowDraft),
  };
}

function patchOf(kind: ReportKind, f: EditForm, hasTopic: boolean): ReportPatch {
  const rows = (list: RowDraft[]) => list.map((r) => ({ mentionId: r.mentionId, summary: r.summary }));
  const p: ReportPatch = {
    title: f.title,
    issueNo: Number(f.issueNo),
    org: f.org,
    recipients: f.recipients,
    issueDay: f.issueDay,
    lead: f.lead,
    overview: lines(f.overview),
    analysis: f.analysis,
    risks: f.risks,
  };
  if (kind !== "daily") p.suggestions = f.suggestions;
  if (kind === "monthly") {
    p.features = lines(f.features);
    p.regionHotspots = f.hotspots.map((h) => ({ region: h.region, points: lines(h.points) }));
  } else {
    p.negatives = rows(f.negatives);
    p.positives = rows(f.positives);
  }
  if (kind === "daily" || kind === "weekly") p.notices = rows(f.notices);
  if (hasTopic) p.topic = { name: f.topicName, text: f.topicText, rows: rows(f.topicRows) };
  return p;
}

/** 一节一节的文字（小标题 + 正文）：可以改、上移下移、删除、添加 */
function SectionsEditor({ value, onChange, what }: { value: ReportSection[]; onChange: (v: ReportSection[]) => void; what: string }) {
  const update = (i: number, patch: Partial<ReportSection>) => onChange(value.map((s, k) => (k === i ? { ...s, ...patch } : s)));
  const move = (i: number, d: -1 | 1) => {
    const next = [...value];
    [next[i], next[i + d]] = [next[i + d]!, next[i]!];
    onChange(next);
  };
  return (
    <div className="space-y-3">
      {!value.length && <p className="text-[13px] text-ink-3">这一部分没有内容，下载的 Word 里会写「无」或省略。</p>}
      {value.map((s, i) => (
        <div key={i} className="rounded-md border border-line p-3">
          <div className="flex items-center gap-2">
            <span className="tnum w-6 shrink-0 text-right text-[13px] text-ink-3">{i + 1}</span>
            <input className="field flex-1" aria-label={`${what}第 ${i + 1} 节的小标题`} placeholder="小标题（可以不填）" value={s.heading} onChange={(e) => update(i, { heading: e.target.value })} />
            <button type="button" aria-label={`${what}第 ${i + 1} 节上移`} disabled={i === 0} onClick={() => move(i, -1)} className="rounded p-1 text-ink-3 hover:text-ink disabled:opacity-30">
              <ArrowUp className="size-4" aria-hidden />
            </button>
            <button type="button" aria-label={`${what}第 ${i + 1} 节下移`} disabled={i === value.length - 1} onClick={() => move(i, 1)} className="rounded p-1 text-ink-3 hover:text-ink disabled:opacity-30">
              <ArrowDown className="size-4" aria-hidden />
            </button>
            <button type="button" aria-label={`删除${what}第 ${i + 1} 节`} onClick={() => onChange(value.filter((_, k) => k !== i))} className="rounded p-1 text-ink-3 hover:text-high">
              <Trash2 className="size-4" aria-hidden />
            </button>
          </div>
          <textarea
            className="field mt-2"
            aria-label={`${what}第 ${i + 1} 节的正文`}
            rows={Math.min(14, Math.max(3, Math.ceil(s.body.length / 46) + s.body.split("\n").length - 1))}
            value={s.body}
            onChange={(e) => update(i, { body: e.target.value })}
          />
        </div>
      ))}
      <Button size="sm" icon={<Plus className="size-3.5" aria-hidden />} onClick={() => onChange([...value, { heading: "", body: "" }])}>
        添加一节
      </Button>
    </div>
  );
}

/** 表格：只能删除条目、修改舆情概要；删错了可以恢复 */
function RowsEditor({ rows, original, onChange, what }: { rows: RowDraft[]; original: RowDraft[]; onChange: (v: RowDraft[]) => void; what: string }) {
  const removed = original.filter((o) => !rows.some((r) => r.mentionId === o.mentionId));
  const restore = () => onChange(original.map((o) => rows.find((r) => r.mentionId === o.mentionId) ?? o));
  return (
    <div>
      {!rows.length && <p className="text-[13px] text-ink-3">表格里没有条目了，下载的 Word 里这一节写「无」。</p>}
      <ol className="space-y-2">
        {rows.map((r, i) => (
          <li key={r.mentionId} className="flex gap-3 rounded-md border border-line p-3">
            <span className="tnum w-6 shrink-0 pt-0.5 text-right text-[13px] text-ink-3">{i + 1}</span>
            <div className="min-w-0 flex-1">
              <div className="text-[14px]">
                <OriginLink url={r.url} className="font-medium text-ink underline-offset-2 hover:underline">
                  {r.tag ? `（${r.tag}）` : ""}
                  {r.title}
                </OriginLink>
                <span className="ml-2 text-[12px] text-ink-3">{PLATFORM_LABEL[r.platform]}</span>
              </div>
              <textarea
                className="field mt-1.5 !min-h-[52px] text-[13px]"
                aria-label={`${what}第 ${i + 1} 条的舆情概要`}
                rows={2}
                value={r.summary}
                placeholder="舆情概要"
                onChange={(e) => onChange(rows.map((x) => (x.mentionId === r.mentionId ? { ...x, summary: e.target.value } : x)))}
              />
            </div>
            <button
              type="button"
              aria-label={`从${what}里去掉第 ${i + 1} 条`}
              title="从表格里去掉这一条（不影响采集到的数据）"
              onClick={() => onChange(rows.filter((x) => x.mentionId !== r.mentionId))}
              className="h-fit rounded px-1.5 py-0.5 text-[13px] text-ink-2 hover:bg-sunken hover:text-high"
            >
              去掉
            </button>
          </li>
        ))}
      </ol>
      {removed.length > 0 && (
        <p className="mt-2 text-[13px] text-ink-3">
          已去掉 {removed.length} 条。
          <button type="button" onClick={restore} className="ml-1 inline-flex items-center gap-1 text-ink-2 underline-offset-2 hover:text-ink hover:underline">
            <Undo2 className="size-3.5" aria-hidden />
            恢复
          </button>
        </p>
      )}
    </div>
  );
}

const intOk = (s: string) => /^\d{1,6}$/.test(s) && Number(s) > 0;
const dayOk = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00+08:00`));

export function ReportEditor({ id }: { id: number }) {
  const toast = useToast();
  const r = useApi<ReportView>(`/api/reports/${id}`);
  const [form, setForm] = useState<EditForm | null>(null);
  const [initial, setInitial] = useState<EditForm | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!r.data?.content || form) return;
    const f = formOf(r.data, r.data.content);
    setForm(f);
    setInitial(f);
  }, [r.data, form]);

  if (r.error) return <ErrorNote message={r.error} onRetry={() => void r.reload()} />;
  if (!r.data) return <Spinner />;
  const v = r.data;
  const c = v.content;
  if (v.status !== "ready" || !c) {
    return (
      <div className="max-w-[980px]">
        <Panel>
          <p className="text-ink-2">{v.status === "generating" ? "报告正在生成，生成好以后才能修改。" : "这份报告没有生成成功，没有可改的内容；可以在报告详情里重新生成。"}</p>
          <div className="mt-3">
            <Button size="sm" onClick={() => navigate(`/reports/${id}`)}>
              回到报告详情
            </Button>
          </div>
        </Panel>
      </div>
    );
  }
  if (!form || !initial) return <Spinner />;

  const kind = v.kind;
  const hasTopic = Boolean(c.topic);
  const dirty = JSON.stringify(patchOf(kind, form, hasTopic)) !== JSON.stringify(patchOf(kind, initial, hasTopic));
  const problems = [
    !form.title.trim() && "标题不能为空",
    !intOk(form.issueNo) && "期号要填正整数",
    !dayOk(form.issueDay) && "请选择印发日期",
    !form.org.trim() && "编发单位不能为空",
    hasTopic && !form.topicName.trim() && "专题名称不能为空",
  ].filter(Boolean) as string[];
  const set = <K extends keyof EditForm>(k: K, val: EditForm[K]) => setForm((f) => (f ? { ...f, [k]: val } : f));

  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      await api.put<ReportView>(`/api/reports/${id}`, patchOf(kind, form, hasTopic));
      toast("已保存，下载的 Word 会用修改后的内容");
      navigate(`/reports/${id}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };
  const leave = () => {
    if (dirty && !confirm("有修改还没保存，确定离开？")) return;
    navigate(`/reports/${id}`);
  };
  const actions = (
    <div className="flex flex-wrap items-center gap-2">
      {problems.length > 0 ? <span className="text-[13px] text-high">{problems[0]}</span> : dirty ? <span className="text-[13px] text-ink-3">有修改还没保存</span> : null}
      <Button size="sm" onClick={leave}>
        取消
      </Button>
      <Button size="sm" variant="primary" busy={saving} disabled={!dirty || problems.length > 0} onClick={() => void save()}>
        保存
      </Button>
    </div>
  );
  const tables = kind !== "monthly";
  const special = kind === "special";

  return (
    <div className="max-w-[980px]">
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <Button size="sm" variant="ghost" icon={<ArrowLeft className="size-3.5" aria-hidden />} onClick={leave}>
          报告详情
        </Button>
        <span className="flex-1" />
        {actions}
      </div>
      <h1 className="text-[22px] font-bold">修改报告</h1>
      <p className="mt-1 mb-4 max-w-[60em] text-[13px] text-ink-2">
        可以改报告信息和各段文字；表格只能去掉条目、修改舆情概要——标题、传播数据和原文链接来自系统，保证可核验。保存后网页预览和下载的 Word 都用修改后的内容；Excel 明细按当时的数据重新统计，不受影响。「重新生成」会按最新数据整份重写，修改会丢失。
      </p>
      {error && (
        <div className="mb-4">
          <ErrorNote message={error} />
        </div>
      )}
      <div className="space-y-4">
        <Panel title="报告信息">
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="标题" hint="报告列表里显示的名称" className="sm:col-span-2" error={!form.title.trim() ? "标题不能为空" : null}>
              <input className="field" maxLength={120} value={form.title} onChange={(e) => set("title", e.target.value)} />
            </Field>
            <Field label="期号" hint="报头「（第N期）」和文件名；标题是自动生成的会跟着改" error={intOk(form.issueNo) ? null : "要填正整数"}>
              <input className="field" inputMode="numeric" value={form.issueNo} onChange={(e) => set("issueNo", e.target.value.replace(/\D/g, ""))} />
            </Field>
            <Field label="印发日期" hint="报头和文末「印发」栏的日期" error={dayOk(form.issueDay) ? null : "请选择日期"}>
              <input type="date" className="field" value={form.issueDay} onChange={(e) => set("issueDay", e.target.value)} />
            </Field>
            <Field label="编发单位" error={form.org.trim() ? null : "不能为空"}>
              <input className="field" maxLength={60} value={form.org} onChange={(e) => set("org", e.target.value)} />
            </Field>
            <Field label="报送" hint="文末「报送：」后面的内容">
              <input className="field" maxLength={300} value={form.recipients} onChange={(e) => set("recipients", e.target.value)} />
            </Field>
          </div>
        </Panel>

        <Panel title={special ? "导语与总体态势" : "导语与概述"}>
          <div className="space-y-4">
            <Field label="导语">
              <textarea className="field" rows={Math.min(10, Math.max(4, Math.ceil(form.lead.length / 46)))} value={form.lead} onChange={(e) => set("lead", e.target.value)} />
            </Field>
            <Field label={special ? "1.总体态势" : "导语后的概述"} hint="一行一段">
              <textarea className="field" rows={Math.min(12, Math.max(3, form.overview.split("\n").length + 1))} value={form.overview} onChange={(e) => set("overview", e.target.value)} />
            </Field>
          </div>
        </Panel>

        {tables && (
          <>
            <Panel title={special ? "2.2 负面舆情列表" : "负面舆情top"}>
              <RowsEditor what="负面舆情表格" rows={form.negatives} original={initial.negatives} onChange={(x) => set("negatives", x)} />
            </Panel>
            <Panel title={special ? "2.1 正面舆情列表" : "正面舆情top"}>
              <RowsEditor what="正面舆情表格" rows={form.positives} original={initial.positives} onChange={(x) => set("positives", x)} />
            </Panel>
            {!special && initial.notices.length > 0 && (
              <Panel title="政务舆情">
                <RowsEditor what="政务舆情表格" rows={form.notices} original={initial.notices} onChange={(x) => set("notices", x)} />
              </Panel>
            )}
            {hasTopic && (
              <Panel title="专题">
                <div className="space-y-4">
                  <Field label="专题名称" hint="Word 里这一节的标题，例如「冬游西藏」" error={form.topicName.trim() ? null : "不能为空"}>
                    <input className="field" maxLength={40} value={form.topicName} onChange={(e) => set("topicName", e.target.value)} />
                  </Field>
                  <Field label="专题内容">
                    <textarea className="field" rows={Math.min(10, Math.max(3, Math.ceil(form.topicText.length / 46)))} value={form.topicText} onChange={(e) => set("topicText", e.target.value)} />
                  </Field>
                  {initial.topicRows.length > 0 && <RowsEditor what="专题表格" rows={form.topicRows} original={initial.topicRows} onChange={(x) => set("topicRows", x)} />}
                </div>
              </Panel>
            )}
          </>
        )}

        {kind === "monthly" && (
          <Panel title="分区域负面舆情热点梳理">
            <p className="mb-3 text-[13px] text-ink-3">每个地市一行一条热点；清空的地市不出现在报告里。</p>
            <div className="grid gap-4 sm:grid-cols-2">
              {form.hotspots.map((h, i) => (
                <Field key={h.region} label={h.region === "阿里" ? "阿里地区" : `${h.region}市`}>
                  <textarea
                    className="field"
                    rows={Math.min(8, Math.max(3, h.points.split("\n").length + 1))}
                    value={h.points}
                    onChange={(e) => set("hotspots", form.hotspots.map((x, k) => (k === i ? { ...x, points: e.target.value } : x)))}
                  />
                </Field>
              ))}
            </div>
          </Panel>
        )}

        <Panel title={kind === "monthly" ? "负面舆情归类分析" : special ? "2.3–2.4 分析" : "重点舆情问题分析"}>
          <SectionsEditor what="分析" value={form.analysis} onChange={(x) => set("analysis", x)} />
        </Panel>

        {kind === "monthly" && (
          <Panel title="本月舆情传播特征研判">
            <Field label="传播特征" hint="一行一条，下载时自动编号">
              <textarea className="field" rows={Math.min(10, Math.max(3, form.features.split("\n").length + 1))} value={form.features} onChange={(e) => set("features", e.target.value)} />
            </Field>
          </Panel>
        )}

        <Panel title={kind === "daily" ? "综合风险研判预判" : kind === "weekly" ? "总结与建议：整体舆情态势" : kind === "monthly" ? "风险综合研判" : "3.舆情研判"}>
          <SectionsEditor what="研判" value={form.risks} onChange={(x) => set("risks", x)} />
        </Panel>

        {kind !== "daily" && (
          <Panel title={kind === "weekly" ? "总结与建议：工作建议" : special ? "4.工作建议" : "工作建议"}>
            <SectionsEditor what="建议" value={form.suggestions} onChange={(x) => set("suggestions", x)} />
          </Panel>
        )}
      </div>
      <div className="mt-4 flex justify-end">{actions}</div>
    </div>
  );
}
