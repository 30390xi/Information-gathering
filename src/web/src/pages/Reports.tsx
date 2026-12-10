/**
 * 报告中心：日报、周报、月报、专报（版式与以往的《西藏文旅舆情监测日报 / 周报 / 月报 / 专报》一致）。
 * 列表 + 生成对话框 + 详情（网页预览、下载 Word / Excel、重新生成）。
 */
import { useEffect, useMemo, useState } from "react";
import { ArrowLeft, Download, FileText, RefreshCw, Trash2 } from "lucide-react";
import type { Paged, Platform, ReportContent, ReportKind, ReportRow, ReportSummary, ReportView } from "../../../shared/types.ts";
import { OPINION_LEVEL_TEXT, PLATFORM_LABEL, PLATFORMS, REPORT_KIND_TEXT } from "../../../shared/types.ts";
import { api, qs } from "../lib/api.ts";
import { useApi } from "../lib/hooks.ts";
import { fmtAgo, fmtNum, shiftDay, todayDay } from "../lib/format.ts";
import { navigate } from "../lib/router.ts";
import { loadTibetSettings } from "../lib/tibet.ts";
import { Button, Dialog, Empty, ErrorNote, Field, OriginLink, Pager, Panel, Segmented, Spinner, Toggle, cx, useToast } from "../ui.tsx";
import { useProjects } from "../App.tsx";

const KINDS: ReportKind[] = ["daily", "weekly", "monthly", "special"];
/** 专报的平台：需求里列的小红书、抖音、微博、视频号、公众号、快手、媒体官网放在前面；默认全选（只统计官方媒体发布的，不会混进别的内容） */
const SPECIAL_PLATFORMS: Platform[] = [...new Set<Platform>(["xhs", "douyin", "weibo", "channels", "wechat", "kuaishou", "news", "paper", ...PLATFORMS])];
const DEFAULT_MEDIA = ["新华社", "人民日报", "中央广播电视总台", "西藏日报", "西藏广播电视台", "经济日报"];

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
 * 列表
 * ------------------------------------------------------------------ */

export function ReportsPage() {
  const [kind, setKind] = useState<ReportKind | "all">("all");
  const [page, setPage] = useState(1);
  const [open, setOpen] = useState(false);
  const list = useApi<Paged<ReportSummary>>(`/api/reports${qs({ kind: kind === "all" ? undefined : kind, page, pageSize: 20 })}`);
  const generating = (list.data?.items ?? []).some((r) => r.status === "generating");
  useEffect(() => {
    if (!generating) return;
    const t = setInterval(() => void list.reload(), 3_000);
    return () => clearInterval(t);
  }, [generating, list.reload]);
  return (
    <div className="max-w-[1180px]">
      <header className="mb-4 flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-[26px] font-bold">报告中心</h1>
          <p className="mt-1.5 max-w-[62em] text-ink-2">
            按以往的《西藏文旅舆情监测日报 / 周报 / 月报 / 专报》版式生成报告：数字由系统统计，分析研判由 AI 撰写（没配 AI 时按规则生成），可下载 Word 和 Excel（全部明细、阅读量、互动量、原文链接）。
          </p>
        </div>
        <Button variant="primary" icon={<FileText className="size-4" aria-hidden />} onClick={() => setOpen(true)}>
          生成报告
        </Button>
      </header>
      <div className="mb-3">
        <Segmented
          label="报告类型"
          value={kind}
          onChange={(v) => {
            setKind(v);
            setPage(1);
          }}
          options={[{ value: "all" as const, label: "全部" }, ...KINDS.map((k) => ({ value: k, label: REPORT_KIND_TEXT[k] }))]}
        />
      </div>
      <Panel bodyClass="p-0">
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
        {list.data && !list.data.items.length && (
          <div className="px-4">
            <Empty title="还没有报告" action={<Button onClick={() => setOpen(true)}>生成第一份</Button>}>
              日报统计某一天，周报统计截至某天的 7 天，月报统计一个自然月，专报按自选时间段统计官方媒体发布的稿件。
            </Empty>
          </div>
        )}
        {list.data && list.data.items.length > 0 && (
          <ul className="divide-y divide-line">
            {list.data.items.map((r) => (
              <li key={r.id}>
                <a href={`#/reports/${r.id}`} className="flex flex-wrap items-center gap-x-4 gap-y-1 px-4 py-3 text-ink no-underline hover:bg-sunken">
                  <span className="w-12 shrink-0 rounded bg-sign-wash px-1.5 py-0.5 text-center text-[13px]">{REPORT_KIND_TEXT[r.kind]}</span>
                  <span className="min-w-0 flex-1 font-medium">{r.title}</span>
                  <span className="tnum text-[13px] text-ink-2">{rangeLabel(r)}</span>
                  {r.counts && (
                    <span className="tnum text-[13px] text-ink-2">
                      共 {fmtNum(r.counts.total)} 条 · 负面 {fmtNum(r.counts.negative)}
                    </span>
                  )}
                  <span className={cx("text-[13px]", r.status === "failed" ? "text-high" : "text-ink-3")}>
                    {r.status === "generating" ? "生成中…" : r.status === "failed" ? "生成失败" : fmtAgo(r.finishedAt ?? r.createdAt)}
                  </span>
                </a>
              </li>
            ))}
          </ul>
        )}
        {list.data && (
          <div className="border-t border-line px-4 py-2.5">
            <Pager page={page} pageSize={list.data.pageSize} total={list.data.total} onPage={setPage} />
          </div>
        )}
      </Panel>
      <GenerateReportDialog open={open} onClose={() => setOpen(false)} />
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
    if (!confirm("删除这份报告？")) return;
    await api.del(`/api/reports/${id}`);
    navigate("/reports");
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
              </p>
            )}
            <ReportBody c={c} />
          </>
        )}
      </Panel>
    </div>
  );
}
