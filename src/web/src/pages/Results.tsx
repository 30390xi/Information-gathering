/**
 * 采集结果管理（RuoYi 式列表页）：全部项目的舆情条目，可搜索、批量处理、导出。
 * 传入 projectId 时只看这个项目（项目页的「采集结果」标签复用它）。
 */
import { useEffect, useMemo, useState } from "react";
import { Ban, CheckCheck, Download, FilePlus2, Sparkles, Trash2, Undo2, X } from "lucide-react";
import type { MentionBatchAction, MentionView, Paged, SourceView } from "../../../shared/types.ts";
import { OPINION_LEVEL_TEXT, OPINION_LEVELS, PLATFORM_LABEL, PLATFORMS, REGION_TAGS } from "../../../shared/types.ts";
import { fmtNum } from "../lib/format.ts";
import { LEVEL_CLASS, useMediaNames } from "../lib/tibet.ts";
import { api, qs } from "../lib/api.ts";
import { useApi } from "../lib/hooks.ts";
import { fmtTime } from "../lib/format.ts";
import { replaceQuery, useQueryNavigation } from "../lib/router.ts";
import { MentionDrawer, useMentionNav } from "../components/Mentions.tsx";
import { ManualEntryDialog } from "../components/ManualEntry.tsx";
import { Checkbox, FormItem, LinkButton, Pagination, SearchForm, TD, TH, Toolbar, useSelection } from "../components/AdminTable.tsx";
import { Button, Dialog, Empty, ErrorNote, OriginLink, RiskTag, ScoreTile, Spinner, cx, toneOf, useToast } from "../ui.tsx";
import { useProjects } from "../App.tsx";

type Filters = {
  projectId: string;
  label: string;
  platform: string;
  risk: string;
  aiStatus: string;
  state: string;
  q: string;
  days: string;
  runId: string;
  source: string;
  region: string;
  media: string;
  level: string;
  heavy: string;
};
const EMPTY: Filters = { projectId: "", label: "", platform: "", risk: "", aiStatus: "", state: "", q: "", days: "30", runId: "", source: "", region: "", media: "", level: "", heavy: "" };
const KEYS = Object.keys(EMPTY) as (keyof Filters)[];

function fromQuery(q: URLSearchParams): Filters {
  const f = { ...EMPTY };
  for (const k of KEYS) {
    const v = q.get(k);
    if (v !== null) f[k] = v;
  }
  // 从「采集记录」点进来查看某一轮的结果时，不限时间
  if (q.get("runId") && !q.get("days")) f.days = "all";
  return f;
}

function requestParams(f: Filters, fixedProject?: number) {
  return {
    projectId: fixedProject ?? (f.projectId || undefined),
    label: ["positive", "neutral", "negative", "pending"].includes(f.label) ? f.label : undefined,
    relevance: f.label === "irrelevant" ? "irrelevant" : "all",
    platform: f.platform,
    risk: f.risk,
    aiStatus: f.aiStatus,
    state: f.state,
    q: f.q.trim(),
    days: f.days === "all" ? undefined : f.days,
    runId: f.runId,
    source: f.source,
    region: f.region,
    media: f.media,
    level: f.level,
    heavy: f.heavy,
    sort: "matched",
    fold: "0",
  };
}

export function ResultsManager({ projectId, query }: { projectId?: number; query: URLSearchParams }) {
  const toast = useToast();
  const { projects, reload: reloadProjects } = useProjects();
  const sources = useApi<SourceView[]>("/api/sources");
  const mediaNames = useMediaNames();
  const [draft, setDraft] = useState<Filters>(() => fromQuery(query));
  const [applied, setApplied] = useState<Filters>(draft);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(20);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [manualOpen, setManualOpen] = useState(false);
  const [busy, setBusy] = useState(false);

  const params = requestParams(applied, projectId);
  const list = useApi<Paged<MentionView>>(`/api/mentions${qs({ ...params, page, pageSize })}`);
  const { openId, setOpenId, nav } = useMentionNav(list.data, setPage);
  const pageIds = useMemo(() => (list.data?.items ?? []).map((m) => m.id), [list.data]);
  const sel = useSelection(pageIds);

  useEffect(() => {
    sel.clear();
    const keep: Record<string, string> = {};
    for (const k of KEYS) if (applied[k] !== EMPTY[k] && !(projectId && k === "projectId")) keep[k] = applied[k];
    replaceQuery(keep);
  }, [applied, page, pageSize]); // eslint-disable-line react-hooks/exhaustive-deps

  // 停留在本页时点了带筛选的链接（例如侧栏「采集结果」、某一轮的「查看结果」）：按地址重新筛选
  useQueryNavigation(query, (q) => {
    const f = fromQuery(q);
    setDraft(f);
    setApplied(f);
    setPage(1);
  });

  const set = (k: keyof Filters, v: string) => setDraft((d) => ({ ...d, [k]: v }));
  const search = () => {
    setApplied(draft);
    setPage(1);
  };
  const reset = () => {
    setDraft(EMPTY);
    setApplied(EMPTY);
    setPage(1);
  };
  const clearRun = () => {
    const next = { ...applied, runId: "" };
    setDraft(next);
    setApplied(next);
    setPage(1);
  };

  const act = async (action: MentionBatchAction, label: string, extra: Record<string, unknown> = {}) => {
    if (!sel.ids.length) return;
    setBusy(true);
    try {
      const r = await api.post<{ changed: number }>("/api/mentions/batch", { ids: sel.ids, action, ...extra });
      toast(`${label} ${r.changed} 条`);
      sel.clear();
      await list.reload();
      void reloadProjects();
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setBusy(false);
    }
  };

  const updateRow = (v: MentionView) => list.data && list.setData({ ...list.data, items: list.data.items.map((m) => (m.id === v.id ? v : m)) });
  const inTrash = applied.state === "deleted";
  const none = !sel.ids.length || busy;
  const exportHref = `/api/mentions/export.csv${qs({ ...params })}`;
  const exportXlsx = `/api/mentions/export.xlsx${qs({ ...params })}`;

  return (
    <div>
      <SearchForm onSearch={search} onReset={reset}>
        {!projectId && (
          <FormItem label="项目">
            <select className="field !py-1 text-[13px]" value={draft.projectId} onChange={(e) => set("projectId", e.target.value)}>
              <option value="">全部项目</option>
              {projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </FormItem>
        )}
        <FormItem label="情感" width="w-28">
          <select className="field !py-1 text-[13px]" value={draft.label} onChange={(e) => set("label", e.target.value)}>
            <option value="">全部</option>
            <option value="negative">差评</option>
            <option value="neutral">中评</option>
            <option value="positive">好评</option>
            <option value="pending">待研判</option>
            <option value="irrelevant">不相关</option>
          </select>
        </FormItem>
        <FormItem label="平台" width="w-28">
          <select className="field !py-1 text-[13px]" value={draft.platform} onChange={(e) => set("platform", e.target.value)}>
            <option value="">全部</option>
            {PLATFORMS.map((p) => (
              <option key={p} value={p}>
                {PLATFORM_LABEL[p]}
              </option>
            ))}
          </select>
        </FormItem>
        <FormItem label="来源">
          <select className="field !py-1 text-[13px]" value={draft.source} onChange={(e) => set("source", e.target.value)}>
            <option value="">全部来源</option>
            {(sources.data ?? []).map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
        </FormItem>
        <FormItem label="风险" width="w-28">
          <select className="field !py-1 text-[13px]" value={draft.risk} onChange={(e) => set("risk", e.target.value)}>
            <option value="">全部</option>
            <option value="high">高风险</option>
            <option value="medium">中风险</option>
            <option value="low">低风险</option>
          </select>
        </FormItem>
        <FormItem label="地市" width="w-28">
          <select className="field !py-1 text-[13px]" value={draft.region} onChange={(e) => set("region", e.target.value)}>
            <option value="">全部</option>
            {REGION_TAGS.map((r) => (
              <option key={r} value={r}>
                {r}
              </option>
            ))}
          </select>
        </FormItem>
        <FormItem label="舆情等级" width="w-32">
          <select className="field !py-1 text-[13px]" value={draft.level} onChange={(e) => set("level", e.target.value)}>
            <option value="">全部</option>
            {OPINION_LEVELS.map((l) => (
              <option key={l} value={l}>
                {OPINION_LEVEL_TEXT[l]}
              </option>
            ))}
          </select>
        </FormItem>
        <FormItem label="发布媒体" width="w-36">
          <select className="field !py-1 text-[13px]" value={draft.media} onChange={(e) => set("media", e.target.value)}>
            <option value="">全部</option>
            <option value="*">任一官方媒体</option>
            {mediaNames.map((n) => (
              <option key={n} value={n}>
                {n}
              </option>
            ))}
          </select>
        </FormItem>
        <FormItem label="重磅" width="w-24">
          <select className="field !py-1 text-[13px]" value={draft.heavy} onChange={(e) => set("heavy", e.target.value)}>
            <option value="">全部</option>
            <option value="1">只看重磅</option>
          </select>
        </FormItem>
        <FormItem label="研判" width="w-28">
          <select className="field !py-1 text-[13px]" value={draft.aiStatus} onChange={(e) => set("aiStatus", e.target.value)}>
            <option value="">全部</option>
            <option value="pending">等待研判</option>
            <option value="done">已研判</option>
            <option value="failed">研判失败</option>
            <option value="skipped">未开启</option>
          </select>
        </FormItem>
        <FormItem label="状态" width="w-28">
          <select className="field !py-1 text-[13px]" value={draft.state} onChange={(e) => set("state", e.target.value)}>
            <option value="">全部</option>
            <option value="new">未读</option>
            <option value="read">已读</option>
            <option value="deleted">回收站</option>
          </select>
        </FormItem>
        <FormItem label="发布时间" width="w-28">
          <select className="field !py-1 text-[13px]" value={draft.days} onChange={(e) => set("days", e.target.value)}>
            <option value="7">近 7 天</option>
            <option value="30">近 30 天</option>
            <option value="90">近 90 天</option>
            <option value="365">近一年</option>
            <option value="all">全部</option>
          </select>
        </FormItem>
        <FormItem label="关键词" width="w-44">
          <input className="field !py-1 text-[13px]" value={draft.q} onChange={(e) => set("q", e.target.value)} placeholder="标题、摘要、来源" />
        </FormItem>
      </SearchForm>

      <section aria-label="采集结果列表" className="rounded-lg border border-line bg-panel">
        <Toolbar selected={sel.ids.length} onRefresh={() => void list.reload()} loading={list.loading}>
          {inTrash ? (
            <Button size="sm" variant="primary" disabled={none} icon={<Undo2 className="size-3.5" aria-hidden />} onClick={() => void act("restore", "已恢复")}>
              恢复
            </Button>
          ) : (
            <>
              <Button size="sm" disabled={none} icon={<CheckCheck className="size-3.5" aria-hidden />} onClick={() => void act("read", "已标为已读")}>
                标为已读
              </Button>
              <Button size="sm" disabled={none} icon={<Ban className="size-3.5" aria-hidden />} onClick={() => void act("irrelevant", "已标为不相关")}>
                标为不相关
              </Button>
              <select
                aria-label="把选中的条目改为指定分数"
                disabled={none}
                className="field !h-7 !w-auto !py-0 text-[13px] disabled:opacity-50"
                value=""
                onChange={(e) => e.target.value && void act("score", `已改为 ${e.target.value} 分`, { score: Number(e.target.value) })}
              >
                <option value="">改分…</option>
                <option value="5">5 分（好评）</option>
                <option value="4">4 分（好评）</option>
                <option value="3">3 分（中评）</option>
                <option value="2">2 分（差评）</option>
                <option value="1">1 分（差评）</option>
              </select>
              <Button size="sm" disabled={none} icon={<Sparkles className="size-3.5" aria-hidden />} onClick={() => void act("reanalyze", "已重新排队研判")}>
                重新研判
              </Button>
              <Button size="sm" variant="danger" disabled={none} icon={<Trash2 className="size-3.5" aria-hidden />} onClick={() => setConfirmDelete(true)}>
                删除
              </Button>
            </>
          )}
          <a
            href={exportXlsx}
            title="Excel：标题、链接、发布时间、正文、作者、省份、城市、采集时间、情感、等级、阅读量、互动量……"
            className="inline-flex h-7 items-center gap-1.5 rounded-md border border-line-strong bg-panel px-2.5 text-[13px] font-medium text-ink no-underline hover:border-ink-3"
          >
            <Download className="size-3.5" aria-hidden />
            导出 Excel
          </a>
          <a href={exportHref} className="inline-flex h-7 items-center gap-1.5 rounded-md px-2 text-[13px] text-ink-2 no-underline hover:bg-sunken hover:text-ink">
            CSV
          </a>
          <Button size="sm" icon={<FilePlus2 className="size-3.5" aria-hidden />} onClick={() => setManualOpen(true)} title="采集源没抓到的重要帖子、公众号文章，粘贴链接或标题正文补进来">
            补录舆情
          </Button>
          {applied.runId && (
            <span className="inline-flex items-center gap-1 rounded bg-sign-wash py-0.5 pr-1 pl-2 text-[13px]">
              采集批次 #{applied.runId}
              <button type="button" onClick={clearRun} aria-label="清除采集批次筛选" className="rounded p-0.5 text-ink-3 hover:text-ink">
                <X className="size-3" aria-hidden />
              </button>
            </span>
          )}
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
        {list.data && !list.data.items.length && (
          <div className="px-4">
            <Empty title={inTrash ? "回收站是空的" : "没有符合条件的采集结果"}>{inTrash ? "删除的条目会放在这里，可以恢复。" : "换个筛选条件，或者把发布时间放宽到「全部」。"}</Empty>
          </div>
        )}
        {list.data && list.data.items.length > 0 && (
          <div className={cx("overflow-x-auto", list.loading && "opacity-60")}>
            <table className="w-full min-w-[980px] text-[14px]">
              <thead className="bg-sunken">
                <tr>
                  <th className="w-10 px-3 py-2">
                    <Checkbox label="选中本页全部" checked={sel.allOnPage} indeterminate={sel.someOnPage} onChange={sel.toggleAll} />
                  </th>
                  <th className={TH}>情感</th>
                  <th className={TH}>标题</th>
                  {!projectId && <th className={TH}>项目</th>}
                  <th className={TH}>来源</th>
                  <th className={TH}>时间</th>
                  <th className={TH}>研判</th>
                  <th className={TH}>操作</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {list.data.items.map((m) => {
                  const checked = sel.selected.has(m.id);
                  return (
                    <tr key={m.id} className={cx(checked && "bg-sign-wash/50")}>
                      <td className="px-3 py-2.5 align-top">
                        <Checkbox label={`选中「${m.item.title}」`} checked={checked} onChange={(v) => sel.toggle(m.id, v)} />
                      </td>
                      <td className={TD}>
                        <ScoreTile tone={toneOf(m)} score={m.effective.score} size="sm" />
                      </td>
                      <td className={cx(TD, "max-w-[34em]")}>
                        <OriginLink url={m.item.url} className={cx("line-clamp-2 text-ink no-underline hover:underline", m.state === "new" && !inTrash ? "font-semibold" : "")}>
                          {m.item.title}
                        </OriginLink>
                        {(m.ai.summary || m.item.summary) && <p className="mt-0.5 line-clamp-1 text-[13px] text-ink-3">{m.ai.summary || m.item.summary}</p>}
                      </td>
                      {!projectId && (
                        <td className={cx(TD, "whitespace-nowrap")}>
                          <a href={`#/p/${m.projectId}`} className="text-ink-2 no-underline hover:underline">
                            {m.projectName}
                          </a>
                        </td>
                      )}
                      <td className={cx(TD, "text-[13px]")}>
                        <div className="max-w-[10em] truncate">{m.item.tags.media ?? (m.item.siteName || m.item.sourceName)}</div>
                        <div className="text-ink-3">
                          {PLATFORM_LABEL[m.item.platform]}
                          {m.item.tags.region && <span> · {m.item.tags.region}</span>}
                          {m.item.metrics.rating !== undefined && <span className="tnum text-ink-2"> · 打分 {m.item.metrics.rating}/5</span>}
                        </div>
                        <div className="tnum text-ink-3">
                          阅读 {fmtNum(m.item.spread.reads)} · 互动 {fmtNum(m.item.spread.interactions)}
                        </div>
                      </td>
                      <td className={cx(TD, "tnum text-[13px] whitespace-nowrap")}>
                        <div title="发布时间">{fmtTime(m.item.publishedAt ?? m.item.firstSeenAt)}</div>
                        <div className="text-ink-3" title="入库时间">
                          入库 {fmtTime(m.matchedAt)}
                        </div>
                      </td>
                      <td className={cx(TD, "text-[13px]")}>
                        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                          {m.level && <span className={cx("rounded border px-1 text-[12px]", LEVEL_CLASS[m.level])}>{OPINION_LEVEL_TEXT[m.level]}</span>}
                          {m.item.tags.heavy && <span className="rounded border border-sign px-1 text-[12px] text-sign">重磅</span>}
                          {m.ai.category && <span className="text-ink-2">{m.ai.category}</span>}
                          <RiskTag risk={m.ai.risk} />
                        </div>
                        <div className="text-ink-3">
                          {inTrash
                            ? `删除于 ${fmtTime(m.deletedAt)}`
                            : m.ai.status === "pending"
                              ? "等待研判"
                              : m.ai.status === "failed"
                                ? "研判失败"
                                : m.ai.status === "skipped"
                                  ? "未开启研判"
                                  : m.manual.score !== null || m.manual.relevant !== null
                                    ? "已人工校正"
                                    : m.state === "new"
                                      ? "未读"
                                      : "已读"}
                        </div>
                      </td>
                      <td className={cx(TD, "whitespace-nowrap")}>
                        <LinkButton onClick={() => setOpenId(m.id)}>详情</LinkButton>
                        {inTrash ? (
                          <LinkButton
                            onClick={() =>
                              void api.post("/api/mentions/batch", { ids: [m.id], action: "restore" }).then(
                                () => {
                                  toast("已恢复");
                                  void list.reload();
                                  void reloadProjects();
                                },
                                (err: unknown) => toast(err instanceof Error ? err.message : String(err), "error"),
                              )
                            }
                          >
                            恢复
                          </LinkButton>
                        ) : (
                          <LinkButton
                            danger
                            onClick={() =>
                              void api.del(`/api/mentions/${m.id}`).then(
                                () => {
                                  toast("已移到回收站，可在「状态 → 回收站」里恢复");
                                  void list.reload();
                                  void reloadProjects();
                                },
                                (err: unknown) => toast(err instanceof Error ? err.message : String(err), "error"),
                              )
                            }
                          >
                            删除
                          </LinkButton>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
        {list.data && (
          <Pagination
            page={list.data.page}
            pageSize={pageSize}
            pageSizes={[10, 20, 50, 100, 500, 1000]}
            total={list.data.total}
            onPage={setPage}
            onPageSize={(n) => {
              setPageSize(n);
              setPage(1);
            }}
          />
        )}
      </section>

      <ManualEntryDialog
        open={manualOpen}
        onClose={() => setManualOpen(false)}
        projectId={projectId ?? (applied.projectId ? Number(applied.projectId) : null)}
        onDone={(r) => {
          setManualOpen(false);
          void list.reload();
          void reloadProjects();
          setOpenId(r.mentionId);
        }}
      />

      <MentionDrawer
        id={openId}
        nav={nav}
        onClose={() => setOpenId(null)}
        onChange={(v) => {
          updateRow(v);
          void reloadProjects();
        }}
        onBulkChange={() => {
          void list.reload();
          void reloadProjects();
        }}
      />

      <Dialog
        open={confirmDelete}
        onClose={() => setConfirmDelete(false)}
        title={`删除选中的 ${sel.ids.length} 条？`}
        footer={
          <>
            <Button variant="ghost" onClick={() => setConfirmDelete(false)}>
              取消
            </Button>
            <Button
              variant="danger"
              onClick={() => {
                setConfirmDelete(false);
                void act("delete", "已移到回收站");
              }}
            >
              删除
            </Button>
          </>
        }
      >
        <p className="text-ink-2">删除的条目会移到回收站（状态选「回收站」可以看到和恢复），不再出现在看板和统计里。以后再次采集到同一篇内容，也不会重新出现。</p>
      </Dialog>
    </div>
  );
}
