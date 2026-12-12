import { Fragment, useEffect, useMemo, useState } from "react";
import { ChevronDown, ChevronRight, Trash2 } from "lucide-react";
import type { Paged, RunView } from "../../../shared/types.ts";
import { api, qs } from "../lib/api.ts";
import { useApi } from "../lib/hooks.ts";
import { fmtTime } from "../lib/format.ts";
import { Button, Dialog, Empty, ErrorNote, Pager, Segmented, Spinner, cx, useToast } from "../ui.tsx";
import { Checkbox, LinkButton, useSelection } from "../components/AdminTable.tsx";
import { useProjects } from "../App.tsx";

const STATUS_TEXT: Record<RunView["status"], string> = { running: "进行中", ok: "成功", partial: "部分失败", failed: "失败" };
const STATUS_DOT: Record<RunView["status"], string> = { running: "bg-pos", ok: "bg-ok", partial: "bg-mid", failed: "bg-high" };
const KIND_TEXT: Record<RunView["kind"], string> = { project: "项目采集", feed: "订阅抓取", ingest: "接口推送" };

/** 这一轮被作者 / 域名黑名单拦下的条数（各个任务加起来） */
function blockedOf(r: RunView): number {
  return r.tasks.reduce((n, t) => n + (t.blocked ?? 0), 0);
}

function duration(r: RunView): string {
  if (!r.finishedAt) return "";
  const s = Math.round((Date.parse(r.finishedAt) - Date.parse(r.startedAt)) / 1000);
  return s >= 60 ? `${Math.floor(s / 60)} 分 ${s % 60} 秒` : `${s} 秒`;
}

/** fixedProjectId：嵌在项目页「采集记录」标签里时只看这个项目 */
export function RunsPage({ projectId: fixedProjectId }: { projectId?: number } = {}) {
  const { projects } = useProjects();
  const toast = useToast();
  const [status, setStatus] = useState<"" | "failed" | "partial">("");
  const [projectId, setProjectId] = useState<number | "">("");
  const [page, setPage] = useState(1);
  const [open, setOpen] = useState<Set<number>>(new Set());
  const { data, error, reload, loading } = useApi<Paged<RunView>>(`/api/runs${qs({ status, projectId: fixedProjectId ?? projectId, page, pageSize: 30 })}`, { refreshMs: 15_000 });
  const items = useMemo(() => data?.items ?? [], [data]);
  // 进行中的不能删（采集结束时还要写回结果），不让勾选
  const pageIds = useMemo(() => items.filter((r) => r.status !== "running").map((r) => r.id), [items]);
  const sel = useSelection(pageIds);
  const chosen = items.filter((r) => sel.selected.has(r.id) && r.status !== "running");
  const [toDelete, setToDelete] = useState<RunView[] | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => sel.clear(), [status, projectId, page]); // eslint-disable-line react-hooks/exhaustive-deps
  // 删光了最后一页：退回上一页
  useEffect(() => {
    if (data && !data.items.length && page > 1) setPage((p) => p - 1);
  }, [data, page]);
  const remove = async (rows: RunView[]) => {
    setToDelete(null);
    setBusy(true);
    try {
      const r = await api.post<{ deleted: number; running: number }>("/api/runs/batch-delete", { ids: rows.map((x) => x.id) });
      toast(`已删除 ${r.deleted} 条采集记录${r.running ? `，${r.running} 条还在进行，没有删除` : ""}`);
      sel.clear();
      await reload();
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setBusy(false);
    }
  };
  const resultsHref = (r: RunView) => (fixedProjectId ? `#/p/${fixedProjectId}/results?runId=${r.id}` : `#/results?runId=${r.id}`);

  return (
    <div className="max-w-[1240px]">
      {!fixedProjectId && (
        <header className="mb-5">
          <h1 className="text-[26px] font-bold">采集记录</h1>
          <p className="mt-1.5 text-ink-2">每一轮采集搜了哪些源、抓到多少、新增多少、命中多少，失败的原因也记在这里。点「查看结果」看这一轮命中的舆情。保留 90 天，也可以勾选删除（只删记录，采集到的内容和舆情不受影响）。</p>
        </header>
      )}
      <div className="mb-4 flex flex-wrap items-center gap-3">
        <Segmented
          label="结果"
          value={status}
          options={[
            { value: "", label: "全部" },
            { value: "failed", label: "失败" },
            { value: "partial", label: "部分失败" },
          ]}
          onChange={(v) => {
            setStatus(v);
            setPage(1);
          }}
        />
        {!fixedProjectId && (
          <select aria-label="项目" className="field !w-auto" value={projectId} onChange={(e) => (setProjectId(e.target.value ? Number(e.target.value) : ""), setPage(1))}>
            <option value="">全部项目</option>
            {projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        )}
        <span className="flex-1" />
        {chosen.length > 0 && <span className="text-[13px] text-ink-3">已选 {chosen.length} 条</span>}
        <Button size="sm" variant="danger" disabled={!chosen.length || busy} icon={<Trash2 className="size-3.5" aria-hidden />} onClick={() => setToDelete(chosen)}>
          删除
        </Button>
      </div>
      {error && <ErrorNote message={error} onRetry={() => void reload()} />}
      {!data && !error && <Spinner />}
      {data && !data.items.length && <Empty title="还没有采集记录">新建项目后会立即采集一轮，之后按周期自动运行。</Empty>}
      {data && data.items.length > 0 && (
        <div className={cx("overflow-x-auto rounded-lg border border-line bg-panel", loading && "opacity-70")}>
          <table className="w-full min-w-[820px] text-[14px]">
            <thead className="bg-sunken text-left text-[13px] text-ink-2">
              <tr>
                <th className="w-9 py-2 pr-1 pl-3">
                  <Checkbox label="选中本页全部（进行中的除外）" checked={sel.allOnPage} indeterminate={sel.someOnPage} onChange={sel.toggleAll} />
                </th>
                <th className="w-8 px-2 py-2" />
                <th className="px-3 py-2 font-medium">开始时间</th>
                <th className="px-3 py-2 font-medium">类型</th>
                <th className="px-3 py-2 font-medium">对象</th>
                <th className="px-3 py-2 font-medium">结果</th>
                <th className="px-3 py-2 text-right font-medium">抓到</th>
                <th className="px-3 py-2 text-right font-medium">新增</th>
                <th className="px-3 py-2 text-right font-medium">命中</th>
                <th className="px-3 py-2 text-right font-medium">用时</th>
                <th className="px-3 py-2 font-medium">操作</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {data.items.map((r) => {
                const expanded = open.has(r.id);
                return (
                  <Fragment key={r.id}>
                    <tr className="hover:bg-sunken/60">
                      <td className="py-2.5 pr-1 pl-3 align-top">
                        {r.status === "running" ? (
                          <span title="进行中，结束后才能删除" className="inline-block size-4" />
                        ) : (
                          <Checkbox label={`选中 ${fmtTime(r.startedAt)} 的采集记录`} checked={sel.selected.has(r.id)} onChange={(v) => sel.toggle(r.id, v)} />
                        )}
                      </td>
                      <td className="px-2 py-2.5 align-top">
                        {r.tasks.length > 0 && (
                          <button
                            type="button"
                            aria-expanded={expanded}
                            aria-label={expanded ? "收起明细" : "展开明细"}
                            className="rounded p-0.5 text-ink-3 hover:text-ink"
                            onClick={() => setOpen((s) => {
                              const n = new Set(s);
                              if (n.has(r.id)) n.delete(r.id);
                              else n.add(r.id);
                              return n;
                            })}
                          >
                            {expanded ? <ChevronDown className="size-4" aria-hidden /> : <ChevronRight className="size-4" aria-hidden />}
                          </button>
                        )}
                      </td>
                      <td className="tnum px-3 py-2.5 align-top whitespace-nowrap">{fmtTime(r.startedAt)}</td>
                      <td className="px-3 py-2.5 align-top text-[13px]">
                        {KIND_TEXT[r.kind]}
                        {r.trigger === "manual" && <span className="ml-1 text-ink-3">（手动）</span>}
                      </td>
                      <td className="px-3 py-2.5 align-top">
                        {r.projectId ? (
                          <a href={`#/p/${r.projectId}`} className="text-ink no-underline hover:underline">
                            {r.projectName ?? `项目 ${r.projectId}`}
                          </a>
                        ) : (
                          r.sourceName ?? r.sourceId
                        )}
                      </td>
                      <td className="px-3 py-2.5 align-top">
                        <span className="inline-flex items-center gap-1.5 text-[13px]">
                          <span aria-hidden className={cx("inline-block size-2 rounded-full", STATUS_DOT[r.status])} />
                          {STATUS_TEXT[r.status]}
                        </span>
                        {r.error && <div className="mt-0.5 line-clamp-2 max-w-[28em] text-[12px] text-ink-3">{r.error}</div>}
                      </td>
                      <td className="tnum px-3 py-2.5 text-right align-top">{r.fetched}</td>
                      <td className="tnum px-3 py-2.5 text-right align-top">{r.inserted}</td>
                      <td className="tnum px-3 py-2.5 text-right align-top">
                        {r.matched}
                        {blockedOf(r) > 0 && (
                          <div className="text-[12px] whitespace-nowrap text-ink-3" title="被作者 / 域名黑名单拦下的条数">
                            屏蔽 {blockedOf(r)}
                          </div>
                        )}
                      </td>
                      <td className="tnum px-3 py-2.5 text-right align-top whitespace-nowrap text-ink-2">{duration(r)}</td>
                      <td className="px-3 py-2.5 align-top text-[13px] whitespace-nowrap">
                        {r.hasResults && (
                          <a href={resultsHref(r)} className="mr-2 text-ink-2 underline-offset-2 hover:text-ink hover:underline">
                            查看结果
                          </a>
                        )}
                        {r.hasItems && (
                          <a href={`#/items?runId=${r.id}`} className="mr-1 text-ink-2 underline-offset-2 hover:text-ink hover:underline">
                            新增内容
                          </a>
                        )}
                        {r.status !== "running" && (
                          <LinkButton danger disabled={busy} onClick={() => setToDelete([r])}>
                            删除
                          </LinkButton>
                        )}
                      </td>
                    </tr>
                    {expanded && (
                      <tr className="bg-sunken/40">
                        <td />
                        <td />
                        <td colSpan={9} className="px-3 pt-1 pb-3">
                          <table className="w-full text-[13px]">
                            <thead className="text-left text-ink-3">
                              <tr>
                                <th className="py-1 pr-3 font-normal">信息源</th>
                                <th className="py-1 pr-3 font-normal">搜索词</th>
                                <th className="py-1 pr-3 font-normal">结果</th>
                                <th className="py-1 pr-3 text-right font-normal">抓到</th>
                                <th className="py-1 pr-3 text-right font-normal">新增</th>
                                <th className="py-1 pr-3 text-right font-normal">命中</th>
                                <th className="py-1 pr-3 text-right font-normal" title="被作者 / 域名黑名单拦下的条数">屏蔽</th>
                                <th className="py-1 text-right font-normal">用时</th>
                              </tr>
                            </thead>
                            <tbody className="tnum">
                              {r.tasks.map((t, i) => (
                                <tr key={i} className="border-t border-line">
                                  <td className="py-1 pr-3">{t.sourceName}</td>
                                  <td className="py-1 pr-3">{t.query ?? "–"}</td>
                                  <td className="py-1 pr-3">
                                    {t.status === "ok" ? "成功" : t.status === "skipped" ? "跳过" : "失败"}
                                    {t.error && <span className="ml-2 text-ink-3">{t.error}</span>}
                                  </td>
                                  <td className="py-1 pr-3 text-right">{t.fetched}</td>
                                  <td className="py-1 pr-3 text-right">{t.inserted}</td>
                                  <td className="py-1 pr-3 text-right">{t.matched}</td>
                                  <td className="py-1 pr-3 text-right">{t.blocked ?? "–"}</td>
                                  <td className="py-1 text-right text-ink-3">{t.ms ? `${(t.ms / 1000).toFixed(1)} 秒` : ""}</td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {data && (
        <div className="mt-3 flex justify-end">
          <Pager page={data.page} pageSize={data.pageSize} total={data.total} onPage={setPage} />
        </div>
      )}
      <Dialog
        open={toDelete !== null}
        onClose={() => setToDelete(null)}
        title={toDelete && toDelete.length === 1 ? "删除这条采集记录？" : `删除选中的 ${toDelete?.length ?? 0} 条采集记录？`}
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
        <p className="text-ink-2">只删除采集记录本身，这一轮采集到的内容和舆情照常保留，看板和统计不受影响。删除后不能恢复。</p>
      </Dialog>
    </div>
  );
}
