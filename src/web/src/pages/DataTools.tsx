/**
 * 数据导出与补齐：七地市每日正负面导出、导入采购数据（识微、清博等导出的 Excel / CSV）、补采历史（数字报、微博账号）。
 */
import { useEffect, useRef, useState } from "react";
import { Download, History, Play, Square, Trash2, Upload } from "lucide-react";
import type { SourceView } from "../../../shared/types.ts";
import { PLATFORM_LABEL } from "../../../shared/types.ts";
import { api, qs } from "../lib/api.ts";
import { useApi } from "../lib/hooks.ts";
import { fmtAgo, fmtNum, shiftDay, todayDay } from "../lib/format.ts";
import { Button, ErrorNote, Field, Panel, Spinner, Toggle, cx, useToast } from "../ui.tsx";
import { useProjects } from "../App.tsx";

type Backfill = {
  id: number;
  sourceId: string;
  sourceName: string | null;
  startDay: string;
  endDay: string;
  status: "queued" | "running" | "done" | "failed" | "cancelled";
  cursor: string | null;
  done: number;
  total: number;
  fetched: number;
  inserted: number;
  matched: number;
  error: string | null;
  updatedAt: string;
};

const STATUS_TEXT: Record<Backfill["status"], string> = { queued: "排队中", running: "进行中", done: "已完成", failed: "失败", cancelled: "已取消" };

type Preview = {
  columns: Record<string, string>;
  total: number;
  withoutUrl: number;
  withSentiment: number;
  skipped: number;
  samples: { title: string; url: string; publishedAt: string | null; platform: string; siteName: string | null; author: string | null; metrics: Record<string, number>; sentimentScore: number | null }[];
};

const FIELD_TEXT: Record<string, string> = {
  title: "标题",
  url: "链接",
  publishedAt: "发布时间",
  siteName: "来源",
  author: "作者 / 账号",
  platform: "平台",
  content: "正文",
  summary: "摘要",
  views: "阅读量",
  likes: "点赞",
  comments: "评论",
  shares: "转发",
  collects: "收藏",
  sentiment: "情感",
};

async function uploadFile<T>(path: string, file: File, params: Record<string, string | number | undefined>): Promise<T> {
  const res = await fetch(`${path}${qs({ ...params, name: file.name })}`, { method: "POST", body: await file.arrayBuffer(), credentials: "same-origin" });
  const data = (await res.json().catch(() => null)) as (T & { error?: string }) | null;
  if (!res.ok) throw new Error(data?.error ?? `上传失败（HTTP ${res.status}）`);
  return data as T;
}

function RegionDailyExport() {
  const { projects } = useProjects();
  const today = todayDay();
  const [start, setStart] = useState(`${today.slice(0, 4)}-01-01`);
  const [end, setEnd] = useState(shiftDay(today, -1));
  const [projectId, setProjectId] = useState("");
  const href = `/api/tibet/region-daily.xlsx${qs({ start, end, projectIds: projectId || undefined })}`;
  return (
    <Panel title="七地市每日正面、负面信息（Excel）">
      <p className="mb-3 max-w-[60em] text-[14px] text-ink-2">
        三张表：每日汇总（每天 × 七地市和全域的信息量、正面、负面、阅读量、互动量）、平台分布（每天各地市各平台的正面、负面条数）、正负面明细（逐条列出标题、平台、发布媒体 / 账号、阅读量、互动量及转发 / 评论 / 收藏 / 点赞、原文链接）。平台没有的数据按 0 计。
      </p>
      <div className="flex flex-wrap items-end gap-3">
        <Field label="开始日期">
          <input type="date" className="field" value={start} max={end} onChange={(e) => setStart(e.target.value)} />
        </Field>
        <Field label="结束日期">
          <input type="date" className="field" value={end} max={today} onChange={(e) => setEnd(e.target.value)} />
        </Field>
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
        <a href={href} className="inline-flex h-9 items-center gap-1.5 rounded-md bg-btn px-3.5 text-sm font-medium text-btn-ink no-underline hover:bg-btn-2">
          <Download className="size-4" aria-hidden />
          下载 Excel
        </a>
      </div>
    </Panel>
  );
}

function ImportPanel() {
  const toast = useToast();
  const { projects } = useProjects();
  const input = useRef<HTMLInputElement | null>(null);
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [projectId, setProjectId] = useState("");
  const [useSentiment, setUseSentiment] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<string | null>(null);

  const pick = async (f: File | null) => {
    setFile(f);
    setPreview(null);
    setResult(null);
    setError(null);
    if (!f) return;
    setBusy(true);
    try {
      setPreview(await uploadFile<Preview>("/api/upload/import-preview", f, {}));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };
  const run = async () => {
    if (!file) return;
    setBusy(true);
    setError(null);
    try {
      const r = await uploadFile<{ total: number; withoutUrl: number; inserted: number; matched: number; blocked: number; sentimentApplied: number; skipped: number }>("/api/upload/import", file, {
        projectId: projectId || undefined,
        useSentiment: useSentiment ? "1" : "0",
      });
      setResult(`共 ${r.total} 条：新入库 ${r.inserted} 条，收进项目 ${r.matched} 条${r.sentimentApplied ? `，采用表里的情感 ${r.sentimentApplied} 条` : ""}${r.withoutUrl ? `；${r.withoutUrl} 条没有链接，已跳过（报告要求原文可核验）` : ""}${r.blocked ? `；${r.blocked} 条被黑名单拦下` : ""}。`);
      toast("导入完成");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Panel title="导入数据（Excel / CSV）">
      <p className="mb-3 max-w-[60em] text-[14px] text-ink-2">
        采购的舆情系统（识微、清博等）或其它渠道导出的表格可以直接导入，用来补齐历史数据（例如 1 月 1 日以来官方媒体的稿件和阅读、转发数据）。按表头认列：标题、链接、发布时间、来源、作者 / 账号、平台、正文、摘要、阅读 / 浏览 / 曝光 / 播放量、点赞、评论、转发 / 转载、收藏、情感。导入后和采集到的内容一样去重、标注地市和发布媒体、进报告。
      </p>
      <input ref={input} type="file" accept=".xlsx,.csv" className="hidden" onChange={(e) => void pick(e.target.files?.[0] ?? null)} />
      <div className="flex flex-wrap items-center gap-3">
        <Button icon={<Upload className="size-4" aria-hidden />} busy={busy && !preview} onClick={() => input.current?.click()}>
          选择文件
        </Button>
        {file && <span className="text-[14px] text-ink-2">{file.name}</span>}
      </div>
      {error && (
        <div className="mt-3">
          <ErrorNote message={error} />
        </div>
      )}
      {preview && (
        <div className="mt-4 space-y-3">
          <p className="text-[14px]">
            认出的列：
            {Object.entries(preview.columns).map(([k, h]) => (
              <span key={k} className="mr-2 inline-block rounded bg-sunken px-1.5 py-0.5 text-[13px]">
                {FIELD_TEXT[k] ?? k} ← {h}
              </span>
            ))}
          </p>
          <p className="text-[14px] text-ink-2">
            共 {preview.total} 条{preview.withoutUrl ? `（其中 ${preview.withoutUrl} 条没有链接，会跳过）` : ""}，{preview.withSentiment} 条带情感{preview.skipped ? `，${preview.skipped} 行不是有效数据` : ""}。前几条：
          </p>
          <ul className="list-disc space-y-0.5 pl-5 text-[13px] text-ink-2">
            {preview.samples.map((s, i) => (
              <li key={i}>
                {s.title}
                <span className="text-ink-3">
                  {" "}
                  · {PLATFORM_LABEL[s.platform as keyof typeof PLATFORM_LABEL] ?? s.platform} · {s.publishedAt?.slice(0, 10) ?? "无日期"}
                  {s.metrics.views ? ` · 阅读 ${fmtNum(s.metrics.views)}` : ""}
                </span>
              </li>
            ))}
          </ul>
          <div className="flex flex-wrap items-end gap-4">
            <Field label="收进项目" hint="选了项目：直接收进这个项目（表里的数据已按关键词筛过）；不选：按各项目的关键词匹配">
              <select className="field" value={projectId} onChange={(e) => setProjectId(e.target.value)}>
                <option value="">按关键词匹配</option>
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </Field>
            <label className="flex items-center gap-3 pb-6 text-[14px]">
              <Toggle checked={useSentiment} onChange={setUseSentiment} label="采用表里的情感" />
              采用表里的情感（不再送 AI 研判）
            </label>
            <div className="pb-6">
              <Button variant="primary" busy={busy} onClick={() => void run()}>
                导入
              </Button>
            </div>
          </div>
        </div>
      )}
      {result && <p className="mt-3 rounded-md bg-sunken px-3 py-2 text-[14px]">{result}</p>}
    </Panel>
  );
}

function BackfillPanel() {
  const toast = useToast();
  const sources = useApi<SourceView[]>("/api/sources");
  const jobs = useApi<Backfill[]>("/api/backfills");
  const today = todayDay();
  const options = (sources.data ?? []).filter((s) => s.type === "paper" || s.type === "weibo_user" || s.type === "douyin_user" || s.type === "kuaishou_user");
  const [sourceId, setSourceId] = useState("");
  const [start, setStart] = useState(`${today.slice(0, 4)}-01-01`);
  const [end, setEnd] = useState(shiftDay(today, -1));
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!sourceId && options[0]) setSourceId(options[0].id);
  }, [options, sourceId]);
  const running = (jobs.data ?? []).some((j) => j.status === "running" || j.status === "queued");
  useEffect(() => {
    if (!running) return;
    const t = setInterval(() => void jobs.reload(), 3_000);
    return () => clearInterval(t);
  }, [running, jobs.reload]);
  const startJob = async () => {
    setBusy(true);
    try {
      await api.post("/api/backfills", { sourceId, startDay: start, endDay: end });
      toast("已开始补采，可以离开这个页面，进度会一直保存");
      await jobs.reload();
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setBusy(false);
    }
  };
  const resumeJob = async (j: Backfill) => {
    try {
      await api.post(`/api/backfills/${j.id}/resume`);
      toast("已从断点继续补采");
      await jobs.reload();
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), "error");
    }
  };
  const removeJob = async (j: Backfill) => {
    if (!confirm(`删除这条补采记录？（已采集入库的数据不会被删除）`)) return;
    try {
      await api.del(`/api/backfills/${j.id}`);
      toast("已删除补采记录");
      await jobs.reload();
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), "error");
    }
  };
  const selected = options.find((s) => s.id === sourceId);
  return (
    <Panel title="补采历史（数字报、微博账号、抖音账号、快手账号）">
      <p className="mb-3 max-w-[60em] text-[14px] text-ink-2">
        数字报逐天读取每一版，只保留写到西藏的稿件；微博账号按月份读取官方媒体账号含关键词的发文（需要微博 Cookie，并在「西藏专项设置 → 官方媒体」填微博 uid）；抖音 / 快手账号按时间窗读取官方媒体主页历史视频（在「西藏专项设置 → 官方媒体」填抖音 sec_uid / 快手 eid，发起任务后由本机采集器 <code className="rounded bg-sunken px-1 py-0.5 text-[12px]">node scripts/local-collector.mjs backfill</code> 执行）。补到的内容和定时采集一样入库、匹配项目、送 AI 研判。
      </p>
      {sources.error && <ErrorNote message={sources.error} />}
      {!options.length && sources.data && <p className="text-[14px] text-ink-3">还没有数字报或微博账号信息源：在「信息源 → 添加信息源」里添加。</p>}
      {options.length > 0 && (
        <div className="flex flex-wrap items-end gap-3">
          <Field label="信息源">
            <select className="field" value={sourceId} onChange={(e) => setSourceId(e.target.value)}>
              {options.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                  {s.enabled ? "" : "（已停用）"}
                </option>
              ))}
            </select>
          </Field>
          <Field label="开始日期">
            <input type="date" className="field" value={start} max={end} onChange={(e) => setStart(e.target.value)} />
          </Field>
          <Field label="结束日期">
            <input type="date" className="field" value={end} max={today} onChange={(e) => setEnd(e.target.value)} />
          </Field>
          <Button variant="primary" busy={busy} icon={<History className="size-4" aria-hidden />} onClick={() => void startJob()} disabled={!sourceId || (selected ? !selected.available && (selected.type === "weibo_user" || selected.type === "douyin_user" || selected.type === "kuaishou_user") : false)}>
            开始补采
          </Button>
          {selected && !selected.available && <span className="pb-2 text-[13px] text-high">{selected.unavailableReason}</span>}
        </div>
      )}
      <div className="mt-4">
        {!jobs.data && !jobs.error && <Spinner />}
        {jobs.data && jobs.data.length > 0 && (
          <table className="w-full text-[13px]">
            <thead className="bg-sunken">
              <tr>
                {["信息源", "时间段", "状态", "进度", "读取 / 新入库 / 收进项目", "更新", ""].map((h) => (
                  <th key={h} className="px-2 py-1.5 text-left font-medium text-ink-2">
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {jobs.data.map((j) => (
                <tr key={j.id}>
                  <td className="px-2 py-1.5">{j.sourceName ?? j.sourceId}</td>
                  <td className="tnum px-2 py-1.5">
                    {j.startDay} 至 {j.endDay}
                  </td>
                  <td className={cx("px-2 py-1.5", j.status === "failed" && "text-high")} title={j.error ?? undefined}>
                    {STATUS_TEXT[j.status]}
                    {j.error && j.status === "failed" ? `：${j.error.slice(0, 40)}` : ""}
                  </td>
                  <td className="tnum px-2 py-1.5">
                    {j.done}/{j.total}
                    {j.cursor ? `（到 ${j.cursor.slice(0, 22)}）` : ""}
                  </td>
                  <td className="tnum px-2 py-1.5">
                    {fmtNum(j.fetched)} / {fmtNum(j.inserted)} / {fmtNum(j.matched)}
                  </td>
                  <td className="px-2 py-1.5 text-ink-3">{fmtAgo(j.updatedAt)}</td>
                  <td className="px-2 py-1.5 whitespace-nowrap">
                    <div className="flex items-center gap-1">
                      {(j.status === "running" || j.status === "queued") && (
                        <Button
                          size="sm"
                          variant="ghost"
                          icon={<Square className="size-3" aria-hidden />}
                          onClick={() => void api.post(`/api/backfills/${j.id}/cancel`).then(() => jobs.reload())}
                        >
                          取消
                        </Button>
                      )}
                      {(j.status === "failed" || j.status === "cancelled") && (
                        <Button size="sm" variant="ghost" icon={<Play className="size-3" aria-hidden />} onClick={() => void resumeJob(j)}>
                          断点续跑
                        </Button>
                      )}
                      {j.status !== "running" && j.status !== "queued" && (
                        <Button size="sm" variant="ghost" icon={<Trash2 className="size-3 text-high" aria-hidden />} onClick={() => void removeJob(j)}>
                          删除
                        </Button>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </Panel>
  );
}

export function DataToolsPage() {
  return (
    <div className="max-w-[1180px] space-y-4">
      <header>
        <h1 className="text-[26px] font-bold">数据导出与补齐</h1>
        <p className="mt-1.5 max-w-[62em] text-ink-2">导出七地市每天的正面、负面信息；导入采购的舆情数据；补采数字报、官方媒体微博账号的历史稿件。采集结果页的「导出 Excel」可以按任意筛选条件导出明细。</p>
      </header>
      <RegionDailyExport />
      <ImportPanel />
      <BackfillPanel />
    </div>
  );
}
