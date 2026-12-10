/**
 * 内容库：所有采集到的原始内容（包括没有命中任何项目的）。
 * 可以按命中情况筛选，批量重新匹配（改了关键词之后）、补抓正文、删除。
 */
import { useEffect, useMemo, useState } from "react";
import { ExternalLink, FileText, GitMerge, Trash2, X } from "lucide-react";
import type { ItemView, MentionView, Paged, SourceView } from "../../../shared/types.ts";
import { PLATFORM_LABEL, PLATFORMS } from "../../../shared/types.ts";
import { api, qs } from "../lib/api.ts";
import { useApi } from "../lib/hooks.ts";
import { fmtTime } from "../lib/format.ts";
import { replaceQuery, useQueryNavigation } from "../lib/router.ts";
import { Checkbox, FormItem, LinkButton, Pagination, SearchForm, TD, TH, Toolbar, useSelection } from "../components/AdminTable.tsx";
import { Button, Dialog, Drawer, Empty, ErrorNote, OriginLink, ScoreTile, Spinner, cx, toneOf, useToast } from "../ui.tsx";
import { useProjects } from "../App.tsx";

type Filters = { q: string; source: string; platform: string; matched: string; projectId: string; contentStatus: string; days: string; runId: string };
const EMPTY: Filters = { q: "", source: "", platform: "", matched: "", projectId: "", contentStatus: "", days: "30", runId: "" };
const KEYS = Object.keys(EMPTY) as (keyof Filters)[];

const CONTENT_TEXT: Record<string, string> = { ok: "有正文", pending: "抓取中", failed: "抓取失败", none: "无正文", skipped: "无需正文" };

function fromQuery(q: URLSearchParams): Filters {
  const f = { ...EMPTY };
  for (const k of KEYS) {
    const v = q.get(k);
    if (v !== null) f[k] = v;
  }
  if (q.get("runId") && !q.get("days")) f.days = "all";
  return f;
}

export function ItemsLibrary({ query }: { query: URLSearchParams }) {
  const toast = useToast();
  const { projects, reload: reloadProjects } = useProjects();
  const sources = useApi<SourceView[]>("/api/sources");
  const [draft, setDraft] = useState<Filters>(() => fromQuery(query));
  const [applied, setApplied] = useState<Filters>(draft);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(20);
  const [openId, setOpenId] = useState<number | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [busy, setBusy] = useState(false);

  const params = { ...applied, days: applied.days === "all" ? "" : applied.days };
  const list = useApi<Paged<ItemView>>(`/api/items${qs({ ...params, page, pageSize })}`);
  const pageIds = useMemo(() => (list.data?.items ?? []).map((i) => i.id), [list.data]);
  const sel = useSelection(pageIds);

  useEffect(() => {
    sel.clear();
    const keep: Record<string, string> = {};
    for (const k of KEYS) if (applied[k] !== EMPTY[k]) keep[k] = applied[k];
    replaceQuery(keep);
  }, [applied, page, pageSize]); // eslint-disable-line react-hooks/exhaustive-deps

  const set = (k: keyof Filters, v: string) => setDraft((d) => ({ ...d, [k]: v }));
  const apply = (next: Filters) => {
    setDraft(next);
    setApplied(next);
    setPage(1);
  };
  // 停留在本页时点了带筛选的链接（例如侧栏「内容库」、某一轮的「新增内容」）：按地址重新筛选
  useQueryNavigation(query, (q) => apply(fromQuery(q)));

  const act = async (action: "delete" | "rematch" | "fetchContent", ids: number[], label: (n: number) => string) => {
    if (!ids.length) return;
    setBusy(true);
    try {
      const r = await api.post<{ changed: number }>("/api/items/batch", { ids, action });
      toast(label(r.changed));
      sel.clear();
      await list.reload();
      void reloadProjects();
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setBusy(false);
    }
  };

  const none = !sel.ids.length || busy;

  return (
    <div>
      <SearchForm onSearch={() => apply(draft)} onReset={() => apply(EMPTY)}>
        <FormItem label="关键词" width="w-44">
          <input className="field !py-1 text-[13px]" value={draft.q} onChange={(e) => set("q", e.target.value)} placeholder="标题、摘要、来源、链接" />
        </FormItem>
        <FormItem label="命中" width="w-40">
          <select className="field !py-1 text-[13px]" value={draft.matched} onChange={(e) => set("matched", e.target.value)}>
            <option value="">全部</option>
            <option value="yes">已命中项目</option>
            <option value="none">未命中任何项目</option>
          </select>
        </FormItem>
        <FormItem label="项目">
          <select className="field !py-1 text-[13px]" value={draft.projectId} onChange={(e) => set("projectId", e.target.value)}>
            <option value="">不限</option>
            {projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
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
        <FormItem label="正文" width="w-28">
          <select className="field !py-1 text-[13px]" value={draft.contentStatus} onChange={(e) => set("contentStatus", e.target.value)}>
            <option value="">全部</option>
            {Object.entries(CONTENT_TEXT).map(([k, v]) => (
              <option key={k} value={k}>
                {v}
              </option>
            ))}
          </select>
        </FormItem>
        <FormItem label="入库时间" width="w-28">
          <select className="field !py-1 text-[13px]" value={draft.days} onChange={(e) => set("days", e.target.value)}>
            <option value="7">近 7 天</option>
            <option value="30">近 30 天</option>
            <option value="90">近 90 天</option>
            <option value="all">全部</option>
          </select>
        </FormItem>
      </SearchForm>

      <section aria-label="内容列表" className="rounded-lg border border-line bg-panel">
        <Toolbar selected={sel.ids.length} onRefresh={() => void list.reload()} loading={list.loading}>
          <Button size="sm" disabled={none} icon={<GitMerge className="size-3.5" aria-hidden />} onClick={() => void act("rematch", sel.ids, (n) => (n ? `按当前关键词新增命中 ${n} 条` : "没有新的命中"))}>
            重新匹配
          </Button>
          <Button size="sm" disabled={none} icon={<FileText className="size-3.5" aria-hidden />} onClick={() => void act("fetchContent", sel.ids, (n) => (n ? `已排队抓取正文 ${n} 条` : "选中的内容不需要再抓正文"))}>
            补抓正文
          </Button>
          <Button size="sm" variant="danger" disabled={none} icon={<Trash2 className="size-3.5" aria-hidden />} onClick={() => setConfirmDelete(true)}>
            删除
          </Button>
          {applied.runId && (
            <span className="inline-flex items-center gap-1 rounded bg-sign-wash py-0.5 pr-1 pl-2 text-[13px]">
              采集批次 #{applied.runId} 新增的内容
              <button type="button" onClick={() => apply({ ...applied, runId: "" })} aria-label="清除采集批次筛选" className="rounded p-0.5 text-ink-3 hover:text-ink">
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
            <Empty title="没有符合条件的内容">换个筛选条件，或者把入库时间放宽到「全部」。</Empty>
          </div>
        )}
        {list.data && list.data.items.length > 0 && (
          <div className={cx("overflow-x-auto", list.loading && "opacity-60")}>
            <table className="w-full min-w-[920px] text-[14px]">
              <thead className="bg-sunken">
                <tr>
                  <th className="w-10 px-3 py-2">
                    <Checkbox label="选中本页全部" checked={sel.allOnPage} indeterminate={sel.someOnPage} onChange={sel.toggleAll} />
                  </th>
                  <th className={TH}>标题</th>
                  <th className={TH}>来源</th>
                  <th className={TH}>时间</th>
                  <th className={TH}>命中项目</th>
                  <th className={TH}>正文</th>
                  <th className={TH}>操作</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {list.data.items.map((it) => {
                  const checked = sel.selected.has(it.id);
                  return (
                    <tr key={it.id} className={cx(checked && "bg-sign-wash/50")}>
                      <td className="px-3 py-2.5 align-top">
                        <Checkbox label={`选中「${it.title}」`} checked={checked} onChange={(v) => sel.toggle(it.id, v)} />
                      </td>
                      <td className={cx(TD, "max-w-[36em]")}>
                        <OriginLink url={it.url} className="line-clamp-2 text-ink no-underline hover:underline">
                          {it.title}
                        </OriginLink>
                        {it.summary && <p className="mt-0.5 line-clamp-1 text-[13px] text-ink-3">{it.summary}</p>}
                      </td>
                      <td className={cx(TD, "text-[13px]")}>
                        <div className="max-w-[10em] truncate">{it.siteName || it.sourceName}</div>
                        <div className="text-ink-3">{PLATFORM_LABEL[it.platform]}</div>
                      </td>
                      <td className={cx(TD, "tnum text-[13px] whitespace-nowrap")}>
                        <div title="发布时间">{fmtTime(it.publishedAt) || "发布时间未知"}</div>
                        <div className="text-ink-3" title="入库时间">
                          入库 {fmtTime(it.firstSeenAt)}
                        </div>
                      </td>
                      <td className={cx(TD, "text-[13px]")}>
                        {it.projects.length ? (
                          <div className="flex max-w-[14em] flex-wrap gap-1">
                            {it.projects.map((p) => (
                              <a key={p.id} href={`#/p/${p.id}`} className="rounded bg-sign-wash px-1.5 py-0.5 text-ink no-underline hover:underline">
                                {p.name}
                              </a>
                            ))}
                          </div>
                        ) : (
                          <span className="text-ink-3">未命中</span>
                        )}
                      </td>
                      <td className={cx(TD, "text-[13px] whitespace-nowrap text-ink-2")}>{CONTENT_TEXT[it.contentStatus] ?? it.contentStatus}</td>
                      <td className={cx(TD, "whitespace-nowrap")}>
                        <LinkButton onClick={() => setOpenId(it.id)}>详情</LinkButton>
                        <LinkButton onClick={() => void act("rematch", [it.id], (n) => (n ? `新增命中 ${n} 条` : "没有新的命中"))}>匹配</LinkButton>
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
            total={list.data.total}
            onPage={setPage}
            onPageSize={(n) => {
              setPageSize(n);
              setPage(1);
            }}
          />
        )}
      </section>

      <ItemDrawer id={openId} onClose={() => setOpenId(null)} />

      <Dialog
        open={confirmDelete}
        onClose={() => setConfirmDelete(false)}
        title={`删除选中的 ${sel.ids.length} 条内容？`}
        footer={
          <>
            <Button variant="ghost" onClick={() => setConfirmDelete(false)}>
              取消
            </Button>
            <Button
              variant="danger"
              onClick={() => {
                setConfirmDelete(false);
                void act("delete", sel.ids, (n) => `已删除 ${n} 条内容`);
              }}
            >
              删除内容和对应舆情
            </Button>
          </>
        }
      >
        <p className="text-ink-2">内容会从库里彻底删除，各项目里对应的舆情（包括 AI 研判和人工校正）也一起删除，不能恢复。以后再次采集到同一篇内容会重新入库；不想再看到某类内容，请在项目里加排除词。</p>
      </Dialog>
    </div>
  );
}

function ItemDrawer({ id, onClose }: { id: number | null; onClose: () => void }) {
  const [data, setData] = useState<(ItemView & { content: string; mentions: MentionView[] }) | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (id === null) return;
    setData(null);
    setError(null);
    api.get<ItemView & { content: string; mentions: MentionView[] }>(`/api/items/${id}`).then(setData, (err: unknown) => setError(err instanceof Error ? err.message : String(err)));
  }, [id]);
  return (
    <Drawer
      open={id !== null}
      onClose={onClose}
      title={data ? <h2 className="text-[18px] leading-snug font-semibold">{data.title}</h2> : <span className="text-ink-3">内容详情</span>}
      footer={
        data?.url && (
          <a href={data.url} target="_blank" rel="noreferrer noopener" className="inline-flex h-9 items-center gap-1.5 rounded-md bg-btn px-3.5 text-sm font-medium text-btn-ink no-underline hover:bg-btn-2">
            <ExternalLink className="size-4" aria-hidden />
            打开原文
          </a>
        )
      }
    >
      {error && <ErrorNote message={error} />}
      {!data && !error && <Spinner />}
      {data && (
        <div className="space-y-6">
          <dl className="grid grid-cols-[6em_1fr] gap-x-3 gap-y-1.5 text-[13px]">
            <dt className="text-ink-3">来源</dt>
            <dd>{data.siteName || data.sourceName}</dd>
            <dt className="text-ink-3">采集渠道</dt>
            <dd>{data.sourceName}</dd>
            <dt className="text-ink-3">平台</dt>
            <dd>{PLATFORM_LABEL[data.platform]}</dd>
            <dt className="text-ink-3">发布时间</dt>
            <dd>{fmtTime(data.publishedAt) || "未知"}</dd>
            <dt className="text-ink-3">入库时间</dt>
            <dd>{fmtTime(data.firstSeenAt)}</dd>
            {data.runId && (
              <>
                <dt className="text-ink-3">采集批次</dt>
                <dd>
                  <a href={`#/results?runId=${data.runId}`} className="text-ink-2 underline-offset-2 hover:underline">
                    #{data.runId}
                  </a>
                </dd>
              </>
            )}
            <dt className="text-ink-3">原文链接</dt>
            <dd className="min-w-0">
              {data.url ? (
                <a href={data.url} target="_blank" rel="noreferrer noopener" className="break-all text-ink-2 underline-offset-2 hover:underline">
                  {data.url}
                </a>
              ) : (
                <span className="text-ink-3">没有链接（手动补录）</span>
              )}
            </dd>
          </dl>
          <section aria-labelledby="item-mentions">
            <h3 id="item-mentions" className="mb-2 text-[14px] font-semibold">
              命中的项目（{data.mentions.length}）
            </h3>
            {data.mentions.length ? (
              <ul className="list-none space-y-2 p-0">
                {data.mentions.map((m) => (
                  <li key={m.id} className="flex items-center gap-3 rounded-md border border-line px-3 py-2">
                    <ScoreTile tone={toneOf(m)} score={m.effective.score} size="sm" />
                    <div className="min-w-0 flex-1 text-[13px]">
                      <a href={`#/p/${m.projectId}/results`} className="font-medium text-ink no-underline hover:underline">
                        {m.projectName}
                      </a>
                      <p className="text-ink-3">
                        {m.ai.summary || `命中「${m.terms.slice(0, 6).map((t) => (t.length > 36 ? `${t.slice(0, 36)}…` : t)).join("」「")}」`}
                      </p>
                    </div>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-[13px] text-ink-2">没有命中任何项目。改了项目关键词后，可以在列表里点「匹配」重新匹配。</p>
            )}
          </section>
          <section aria-labelledby="item-content">
            <h3 id="item-content" className="mb-2 text-[14px] font-semibold">
              正文
            </h3>
            {data.content ? <div className="prose-zh text-[15px]">{data.content}</div> : <p className="text-[13px] text-ink-3">{data.summary || "没有正文"}</p>}
          </section>
        </div>
      )}
    </Drawer>
  );
}
