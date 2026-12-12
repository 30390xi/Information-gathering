/**
 * 项目管理（RuoYi 式列表页）：所有监测项目一览，启停、立即采集、批量操作。
 */
import { useMemo, useState } from "react";
import { Pause, Play, Plus, Trash2 } from "lucide-react";
import type { ProjectView } from "../../../shared/types.ts";
import { api } from "../lib/api.ts";
import { fmtAgo, fmtNum } from "../lib/format.ts";
import { navigate } from "../lib/router.ts";
import { Checkbox, FormItem, LinkButton, SearchForm, TD, TH, Toolbar, useSelection } from "../components/AdminTable.tsx";
import { Button, Dialog, Empty, Spinner, StatusMark, Toggle, ToneSwatch, cx, projectStatus, useToast, type ProjectStatus } from "../ui.tsx";
import { useProjects } from "../App.tsx";

type Filters = { q: string; enabled: string; status: string };
const EMPTY: Filters = { q: "", enabled: "", status: "" };

export function ProjectsManage() {
  const toast = useToast();
  const { projects, reload, loading } = useProjects();
  const [draft, setDraft] = useState<Filters>(EMPTY);
  const [applied, setApplied] = useState<Filters>(EMPTY);
  const [confirm, setConfirm] = useState<ProjectView[] | null>(null);
  const [busy, setBusy] = useState(false);

  const rows = useMemo(() => {
    const q = applied.q.trim();
    return projects.filter(
      (p) =>
        (!q || p.name.includes(q) || p.keywords.some((k) => k.includes(q))) &&
        (!applied.enabled || String(p.enabled) === applied.enabled) &&
        (!applied.status || projectStatus(p) === (applied.status as ProjectStatus)),
    );
  }, [projects, applied]);
  const sel = useSelection(useMemo(() => rows.map((p) => p.id), [rows]));
  const chosen = rows.filter((p) => sel.selected.has(p.id));

  const run = async (label: string, tasks: (() => Promise<unknown>)[]) => {
    setBusy(true);
    let ok = 0;
    let lastError = "";
    for (const t of tasks) {
      try {
        await t();
        ok += 1;
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
      }
    }
    toast(lastError ? `${label}：成功 ${ok} 个，失败 ${tasks.length - ok} 个（${lastError}）` : `${label} ${ok} 个项目`, lastError ? "error" : "ok");
    sel.clear();
    await reload();
    setBusy(false);
  };

  const setEnabled = (list: ProjectView[], enabled: boolean) => run(enabled ? "已启用" : "已停用", list.map((p) => () => api.put(`/api/projects/${p.id}`, { enabled })));
  const remove = (list: ProjectView[]) => run("已删除", list.map((p) => () => api.del(`/api/projects/${p.id}`)));
  const collect = async (p: ProjectView) => {
    try {
      await api.post(`/api/projects/${p.id}/run`);
      toast(`「${p.name}」开始采集`);
      void reload();
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), "error");
    }
  };

  return (
    <div>
      <SearchForm
        onSearch={() => setApplied(draft)}
        onReset={() => {
          setDraft(EMPTY);
          setApplied(EMPTY);
        }}
      >
        <FormItem label="项目" width="w-44">
          <input className="field !py-1 text-[13px]" value={draft.q} onChange={(e) => setDraft({ ...draft, q: e.target.value })} placeholder="名称或关键词" />
        </FormItem>
        <FormItem label="启用状态" width="w-28">
          <select className="field !py-1 text-[13px]" value={draft.enabled} onChange={(e) => setDraft({ ...draft, enabled: e.target.value })}>
            <option value="">全部</option>
            <option value="true">启用</option>
            <option value="false">停用</option>
          </select>
        </FormItem>
        <FormItem label="舆情状态" width="w-28">
          <select className="field !py-1 text-[13px]" value={draft.status} onChange={(e) => setDraft({ ...draft, status: e.target.value })}>
            <option value="">全部</option>
            <option value="alert">预警</option>
            <option value="watch">关注</option>
            <option value="calm">平稳</option>
          </select>
        </FormItem>
      </SearchForm>

      <section aria-label="项目列表" className="rounded-lg border border-line bg-panel">
        <Toolbar selected={sel.ids.length} onRefresh={() => void reload()} loading={loading}>
          <Button size="sm" variant="primary" icon={<Plus className="size-3.5" aria-hidden />} onClick={() => navigate("/new")}>
            新建项目
          </Button>
          <Button size="sm" disabled={!chosen.length || busy} icon={<Play className="size-3.5" aria-hidden />} onClick={() => void setEnabled(chosen, true)}>
            启用
          </Button>
          <Button size="sm" disabled={!chosen.length || busy} icon={<Pause className="size-3.5" aria-hidden />} onClick={() => void setEnabled(chosen, false)}>
            停用
          </Button>
          <Button size="sm" variant="danger" disabled={!chosen.length || busy} icon={<Trash2 className="size-3.5" aria-hidden />} onClick={() => setConfirm(chosen)}>
            删除
          </Button>
        </Toolbar>
        {loading && !projects.length ? (
          <div className="p-4">
            <Spinner />
          </div>
        ) : !rows.length ? (
          <div className="px-4">
            <Empty title={projects.length ? "没有符合条件的项目" : "还没有项目"} action={!projects.length && <Button variant="primary" onClick={() => navigate("/new")}>新建项目</Button>}>
              {projects.length ? "换个筛选条件试试。" : "每个景区建一个项目，填上景区名作为关键词，系统就会按周期去各个信息源搜索。"}
            </Empty>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[1000px] text-[14px]">
              <thead className="bg-sunken">
                <tr>
                  <th className="w-10 px-3 py-2">
                    <Checkbox label="选中全部项目" checked={sel.allOnPage} indeterminate={sel.someOnPage} onChange={sel.toggleAll} />
                  </th>
                  <th className={TH}>项目</th>
                  <th className={TH}>关键词</th>
                  <th className={TH}>采集</th>
                  <th className={TH}>近 7 天</th>
                  <th className={cx(TH, "text-right")}>未读</th>
                  <th className={TH}>启用</th>
                  <th className={TH}>操作</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {rows.map((p) => {
                  const checked = sel.selected.has(p.id);
                  const w = p.stats.week;
                  return (
                    <tr key={p.id} className={cx(checked && "bg-sign-wash/50")}>
                      <td className="px-3 py-2.5 align-top">
                        <Checkbox label={`选中「${p.name}」`} checked={checked} onChange={(v) => sel.toggle(p.id, v)} />
                      </td>
                      <td className={TD}>
                        <a href={`#/p/${p.id}`} className="font-medium text-ink no-underline hover:underline">
                          {p.name}
                        </a>
                        <div className="mt-0.5">
                          <StatusMark status={projectStatus(p)} />
                        </div>
                      </td>
                      <td className={cx(TD, "max-w-[16em] text-[13px]")}>
                        <div className="flex flex-wrap gap-1">
                          {p.keywords.slice(0, 4).map((k) => (
                            <span key={k} className="rounded bg-sign-wash px-1.5 py-0.5" title={k.length > 20 ? k.slice(0, 200) : undefined}>
                              {k.length > 20 ? `${k.slice(0, 20)}…` : k}
                            </span>
                          ))}
                          {p.keywords.length > 4 && <span className="text-ink-3">等 {p.keywords.length} 个</span>}
                        </div>
                      </td>
                      <td className={cx(TD, "text-[13px] whitespace-nowrap")}>
                        <div>每 {p.intervalHours} 小时</div>
                        <div className={p.lastStatus === "failed" ? "text-high" : "text-ink-3"}>
                          {p.running ? "采集中" : p.lastRunAt ? `${fmtAgo(p.lastRunAt)}${p.lastStatus === "failed" ? "，失败" : p.lastStatus === "partial" ? "，部分失败" : ""}` : "还没采集过"}
                        </div>
                      </td>
                      <td className={cx(TD, "tnum text-[13px] whitespace-nowrap")}>
                        <span className="mr-3 inline-flex items-center gap-1">
                          <ToneSwatch tone="negative" />差 {w.negative}
                        </span>
                        <span className="mr-3 inline-flex items-center gap-1">
                          <ToneSwatch tone="positive" />好 {w.positive}
                        </span>
                        <span className="inline-flex items-center gap-1">
                          <ToneSwatch tone="neutral" />中 {w.neutral}
                        </span>
                      </td>
                      <td className={cx(TD, "tnum text-right")}>{fmtNum(p.stats.unread)}</td>
                      <td className={TD}>
                        <Toggle checked={p.enabled} label={`启用 ${p.name}`} onChange={(v) => void setEnabled([p], v)} />
                      </td>
                      <td className={cx(TD, "whitespace-nowrap")}>
                        <LinkButton onClick={() => navigate(`/p/${p.id}`)}>看板</LinkButton>
                        <LinkButton onClick={() => navigate(`/p/${p.id}/results`)}>采集结果</LinkButton>
                        <LinkButton onClick={() => navigate(`/p/${p.id}/edit`)}>设置</LinkButton>
                        <LinkButton disabled={p.running} onClick={() => void collect(p)}>
                          采集
                        </LinkButton>
                        <LinkButton danger onClick={() => setConfirm([p])}>
                          删除
                        </LinkButton>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <Dialog
        open={confirm !== null}
        onClose={() => setConfirm(null)}
        title={confirm && confirm.length === 1 ? `删除项目「${confirm[0]!.name}」？` : `删除选中的 ${confirm?.length ?? 0} 个项目？`}
        footer={
          <>
            <Button variant="ghost" onClick={() => setConfirm(null)}>
              取消
            </Button>
            <Button
              variant="danger"
              onClick={() => {
                const list = confirm ?? [];
                setConfirm(null);
                void remove(list);
              }}
            >
              删除项目和它的舆情
            </Button>
          </>
        }
      >
        <p className="text-ink-2">项目下已采集的舆情、AI 研判和人工校正都会一起删除，不能恢复。只是暂时不想采集的话，可以把项目停用。</p>
      </Dialog>
    </div>
  );
}
