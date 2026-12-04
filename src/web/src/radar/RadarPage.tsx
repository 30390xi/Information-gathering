import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, CheckCheck, ChevronRight, Database, LayoutTemplate, Loader2, Pencil, Play, Plus, Radar, Search, Trash2 } from "lucide-react";
import { ruleToSimple, type RuleNode } from "../../../shared/radar-rule.ts";
import { t } from "../lib/i18n.ts";
import { PageHeading } from "../components/PageHeading.tsx";
import { formatInterval, radarFetch, relativeTime, useRadarData, type MonitorView, type RadarMeta, type RadarOverview, type SaveResponse, type SearchResponse } from "./api.ts";
import { HitList, type HitFilter } from "./HitList.tsx";
import { MonitorEditor, type EditorSeed } from "./MonitorEditor.tsx";
import { SourceManager } from "./SourceManager.tsx";
import { TEMPLATES } from "./templates.ts";
import { Badge, Button, Empty, Highlight, INPUT, Notice, SELECT, Segmented, Sparkline, Toggle } from "./ui.tsx";

type View = "monitors" | "search" | "sources";
type RadarState = { view: View; monitor: number | null; q: string };

function readState(hash: string): RadarState {
  const query = hash.includes("?") ? hash.slice(hash.indexOf("?") + 1) : "";
  const p = new URLSearchParams(query);
  const view = p.get("view");
  return {
    view: view === "search" || view === "sources" ? view : "monitors",
    monitor: Number(p.get("monitor")) || null,
    q: p.get("q") ?? "",
  };
}

function writeState(s: RadarState): void {
  const p = new URLSearchParams();
  if (s.view !== "monitors") p.set("view", s.view);
  if (s.view === "monitors" && s.monitor) p.set("monitor", String(s.monitor));
  if (s.view === "search" && s.q) p.set("q", s.q);
  const tail = p.toString();
  const url = location.pathname + location.search + "#radar" + (tail ? `?${tail}` : "");
  if (url !== location.pathname + location.search + location.hash) history.replaceState(history.state, "", url);
}

/** 规则的一句话描述（监控卡片与详情用）。 */
export function describeRule(rule: RuleNode): string {
  const s = ruleToSimple(rule);
  if (!s) {
    let n = 0;
    const walk = (node: RuleNode) => {
      if (node.type === "group") node.children.forEach(walk);
      else n += 1;
    };
    walk(rule);
    return t("高级规则 · {n} 个条件", { n });
  }
  const parts: string[] = [];
  if (s.anyKeywords.length) parts.push(t("含 {kw}", { kw: s.anyKeywords.slice(0, 4).join(" / ") + (s.anyKeywords.length > 4 ? "…" : "") }));
  if (s.allKeywords.length) parts.push(t("且含 {kw}", { kw: s.allKeywords.join(" + ") }));
  if (s.excludeKeywords.length) parts.push(t("排除 {kw}", { kw: s.excludeKeywords.slice(0, 3).join(" / ") }));
  if (s.field === "title") parts.push(t("只看标题"));
  if (s.maxAgeHours) parts.push(s.maxAgeHours >= 48 ? t("{n} 天内", { n: Math.round(s.maxAgeHours / 24) }) : t("{n} 小时内", { n: s.maxAgeHours }));
  if (s.lang !== "all") parts.push(s.lang === "zh" ? t("中文") : t("非中文"));
  return parts.join(" · ");
}

function notifySummary(m: MonitorView): string {
  const n = m.notify;
  if (n.mode === "off") return t("不推送");
  const mode = n.mode === "instant" ? t("即时推送") : n.mode === "batch" ? t("每 {n} 分钟攒批", { n: n.batchMinutes }) : t("每天 {time} 汇总", { time: n.dailyAt });
  const channel = n.channel === "webhook" ? "Webhook" : n.channel === "personal" ? t("个人渠道") : "Telegram";
  return `${mode} · ${channel}${n.quietHours ? ` · ${t("免打扰 {q}", { q: n.quietHours })}` : ""}`;
}

function Stat({ label, value, sub, tone }: { label: string; value: string | number; sub?: string; tone?: "bad" }) {
  return (
    <div className="min-w-0 rounded-lg bg-canvas px-3 py-2.5">
      <p className="text-[11px] text-ink-500">{label}</p>
      <p className={`mt-0.5 font-mono text-[18px] font-semibold tabular-nums ${tone === "bad" ? "text-alert" : "text-ink-950"}`}>{value}</p>
      {sub ? <p className="truncate text-[11px] text-ink-500">{sub}</p> : null}
    </div>
  );
}

export function RadarPage({ base, notify }: { base: string; notify: (message: string) => void }) {
  const [state, setState] = useState<RadarState>(() => readState(typeof location === "undefined" ? "" : location.hash));
  const meta = useRadarData<RadarMeta>(`${base}/meta`);
  const overview = useRadarData<RadarOverview>(`${base}/overview`, 30_000);
  const monitors = useRadarData<{ monitors: MonitorView[] }>(`${base}/monitors`, 30_000);
  const [editor, setEditor] = useState<EditorSeed | null>(null);
  const [picking, setPicking] = useState(false);
  const [filter, setFilter] = useState<HitFilter>("new");
  const [refreshKey, setRefreshKey] = useState(0);
  const site = meta.data?.scope === "site";

  // 只在当前确实停留在雷达页时同步 URL：浏览器后退到别的页面时，hashchange 会先于卸载到达，
  // 这里如果照写 #radar 会把后退冲掉
  useEffect(() => {
    if (location.hash.startsWith("#radar")) writeState(state);
  }, [state]);
  useEffect(() => {
    const onHash = () => {
      if (location.hash.startsWith("#radar")) setState(readState(location.hash));
    };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);
  useEffect(() => {
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") setRefreshKey((k) => k + 1);
    }, 60_000);
    return () => window.clearInterval(timer);
  }, []);

  const refreshAll = useCallback(() => {
    overview.reload();
    monitors.reload();
  }, [overview, monitors]);

  const list = monitors.data?.monitors ?? [];
  const selected = state.monitor ? list.find((m) => m.id === state.monitor) ?? null : null;

  const onSaved = (res: SaveResponse, created: boolean) => {
    setEditor(null);
    const parts = [created ? t("已创建「{name}」", { name: res.monitor.name }) : t("已保存「{name}」", { name: res.monitor.name })];
    if (res.backfill?.inserted) parts.push(t("回填 {n} 条历史命中", { n: res.backfill.inserted }));
    if (res.warnings.length) parts.push(res.warnings.join("；"));
    notify(parts.join("，"));
    setState((s) => ({ ...s, view: "monitors", monitor: res.monitor.id }));
    setFilter(created ? "all" : filter);
    refreshAll();
    setRefreshKey((k) => k + 1);
  };

  const toggle = async (m: MonitorView, enabled: boolean) => {
    try {
      await radarFetch(`${base}/monitors/${m.id}`, { method: "PATCH", json: { enabled } });
      monitors.reload();
      overview.reload();
    } catch (err) {
      notify(err instanceof Error ? err.message : String(err));
    }
  };

  const runNow = async (m: MonitorView) => {
    try {
      const res = await radarFetch<{ scheduled: number }>(`${base}/monitors/${m.id}/run`, { method: "POST" });
      notify(t("已排队 {n} 个搜索任务，结果会陆续出现在时间线", { n: res.scheduled }));
      for (const delay of [8_000, 25_000, 60_000]) window.setTimeout(() => { refreshAll(); setRefreshKey((k) => k + 1); }, delay);
    } catch (err) {
      notify(err instanceof Error ? err.message : String(err));
    }
  };

  const readAll = async (m: MonitorView | null) => {
    try {
      await radarFetch(m ? `${base}/monitors/${m.id}/hits/read-all` : `${base}/hits/read-all`, { method: "POST" });
      refreshAll();
      setRefreshKey((k) => k + 1);
    } catch (err) {
      notify(err instanceof Error ? err.message : String(err));
    }
  };

  const remove = async (m: MonitorView) => {
    if (!window.confirm(t("删除监控任务「{name}」？命中记录与主动搜索任务会一并删除。", { name: m.name }))) return;
    try {
      await radarFetch(`${base}/monitors/${m.id}`, { method: "DELETE" });
      notify(t("已删除"));
      setState((s) => ({ ...s, monitor: null }));
      refreshAll();
    } catch (err) {
      notify(err instanceof Error ? err.message : String(err));
    }
  };

  const ov = overview.data;
  const usesAi = list.some((m) => m.enabled && m.ai.enabled);
  const usesTelegram = list.some((m) => m.enabled && m.notify.mode !== "off" && (m.notify.channel === "default" || m.notify.channel === "telegram"));
  const quotaFull = meta.data?.quota.maxMonitors !== null && meta.data !== null && list.length >= (meta.data.quota.maxMonitors ?? Infinity);

  return (
    <div>
      <PageHeading
        title={t("信息雷达")}
        description={t("按你的关键词持续盯住全网：已接入的信息源实时匹配，搜索引擎与社区定时主动搜索，命中后按你的节奏通知。")}
        actions={
          <>
            <Button onClick={() => setPicking(true)} disabled={!meta.data || quotaFull}><LayoutTemplate size={13} /> {t("从模板创建")}</Button>
            <Button variant="primary" onClick={() => setEditor({ kind: "blank" })} disabled={!meta.data || quotaFull}><Plus size={13} /> {t("新建监控")}</Button>
          </>
        }
      />

      {ov ? (
        <div className="mb-4 grid grid-cols-2 gap-2 sm:grid-cols-3 xl:grid-cols-6">
          <Stat label={t("监控任务")} value={`${ov.enabled}/${ov.monitors}`} sub={meta.data?.quota.maxMonitors ? t("配额 {n} 个", { n: meta.data.quota.maxMonitors }) : t("启用 / 全部")} />
          <Stat label={t("今日命中")} value={ov.hitsToday} />
          <Stat label={t("未读")} value={ov.unread} />
          <Stat label={t("搜索任务")} value={ov.tasks} sub={ov.failingTasks ? t("{n} 个失败重试中", { n: ov.failingTasks }) : t("全部正常")} tone={ov.failingTasks ? "bad" : undefined} />
          <Stat label={t("待处理")} value={ov.pendingAi + ov.pendingNotify} sub={t("AI {a} · 通知 {n}", { a: ov.pendingAi, n: ov.pendingNotify })} />
          <Stat label={t("全文索引")} value={ov.index.ready ? t("就绪") : ov.index.pending} sub={ov.index.ready ? t("{n} 条内容", { n: ov.index.items }) : t("条待索引")} />
        </div>
      ) : null}

      <div className="mb-3 space-y-2">
        {ov && usesAi && !ov.aiReady ? <Notice tone="warn">{t("有监控任务开启了 AI 判定，但站点还没配置 AI 引擎；这些命中会按「AI 失败时」的策略处理。")}</Notice> : null}
        {ov && usesTelegram && site && !ov.telegramReady ? <Notice tone="warn">{t("有监控任务选择了 Telegram 推送，但 .env 里没有配置 TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID。")}</Notice> : null}
        {ov && !site && !ov.telegramReady && list.some((m) => m.notify.mode !== "off") ? <Notice tone="info">{t("你还没有配置个人通知渠道，命中会记录在时间线但不会推送。去「账号与通知」配置 Telegram Bot 或 Webhook。")}</Notice> : null}
      </div>

      <div className="mb-3 flex items-center gap-1 border-b border-ink-200">
        {([["monitors", t("监控"), Radar], ["search", t("检索"), Search], ...(site ? [["sources", t("信息源"), Database]] : [])] as [View, string, typeof Radar][]).map(([key, label, Icon]) => (
          <button
            key={key}
            type="button"
            onClick={() => setState((s) => ({ ...s, view: key }))}
            aria-current={state.view === key ? "page" : undefined}
            className={`-mb-px inline-flex items-center gap-1.5 border-b-2 px-3 py-2 text-[13px] font-medium transition-colors ${state.view === key ? "border-accent text-ink-950" : "border-transparent text-ink-500 hover:text-ink-950"}`}
          >
            <Icon size={14} /> {label}
          </button>
        ))}
      </div>

      {monitors.error || meta.error ? <Notice tone="bad">{monitors.error ?? meta.error}</Notice> : null}

      {state.view === "monitors" ? (
        !monitors.data || !meta.data ? (
          <p className="flex items-center gap-1.5 py-10 text-[12px] text-ink-500"><Loader2 size={14} className="animate-spin" /> {t("加载中…")}</p>
        ) : list.length === 0 ? (
          <div className="rounded-lg border border-ink-200">
            <Empty icon={<Radar size={30} />} title={t("还没有监控任务")}>
              {t("从下面的模板开始，或者新建一个空白任务。保存后会先用最近 7 天的内容回填，马上就能看到效果。")}
            </Empty>
            <TemplateGrid onPick={(tpl) => setEditor(tpl ? { kind: "template", template: tpl } : { kind: "blank" })} />
          </div>
        ) : (
          <div className="grid gap-4 lg:grid-cols-[300px_minmax(0,1fr)]">
            <nav aria-label={t("监控任务列表")} className="space-y-1">
              <button
                type="button"
                onClick={() => setState((s) => ({ ...s, monitor: null }))}
                className={`flex w-full items-center justify-between rounded-md px-3 py-2 text-left text-[13px] font-medium transition-colors ${!selected ? "bg-canvas-subtle text-ink-950" : "text-ink-600 hover:bg-surface-hover"}`}
              >
                {t("全部命中")}
                {ov?.unread ? <Badge tone="accent">{ov.unread}</Badge> : null}
              </button>
              {list.map((m) => {
                const failing = m.tasks.some((tk) => tk.failStreak > 0);
                return (
                  <div key={m.id} className={`relative rounded-md border transition-colors ${selected?.id === m.id ? "border-brand-border bg-brand-subtle/50" : "border-transparent hover:bg-surface-hover"}`}>
                    <button
                      type="button"
                      onClick={() => setState((s) => ({ ...s, monitor: m.id }))}
                      aria-current={selected?.id === m.id ? "true" : undefined}
                      className="block w-full rounded-md px-3 py-2.5 pr-14 text-left"
                    >
                      <span className="flex items-center gap-2">
                        <span className={`min-w-0 flex-1 truncate text-[13px] font-medium ${m.enabled ? "text-ink-950" : "text-ink-400"}`}>{m.name}</span>
                        {m.stats.unread ? <Badge tone="accent">{m.stats.unread}</Badge> : null}
                        {failing ? <AlertTriangle size={13} className="text-alert" aria-label={t("有搜索任务失败")} /> : null}
                      </span>
                      <span className="mt-0.5 block truncate text-[11px] text-ink-500">{describeRule(m.rule)}</span>
                      <span className="mt-1.5 flex items-center justify-between gap-2">
                        <Sparkline values={m.stats.daily} label={t("最近 7 天命中")} />
                        <span className="text-[11px] text-ink-400">{m.stats.lastHitAt ? t("最近命中 {time}", { time: relativeTime(m.stats.lastHitAt) }) : t("暂无命中")}</span>
                      </span>
                    </button>
                    <span className="absolute top-2.5 right-3">
                      <Toggle label={t("启用 {name}", { name: m.name })} checked={m.enabled} onChange={(v) => void toggle(m, v)} />
                    </span>
                  </div>
                );
              })}
            </nav>

            <div className="min-w-0 rounded-lg border border-ink-200">
              {selected ? (
                <MonitorHeader
                  m={selected}
                  onEdit={() => setEditor({ kind: "edit", monitor: selected })}
                  onRun={() => void runNow(selected)}
                  onReadAll={() => void readAll(selected)}
                  onDelete={() => void remove(selected)}
                />
              ) : (
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-ink-100 px-5 py-3">
                  <div>
                    <h3 className="text-[14px] font-semibold text-ink-950">{t("全部命中")}</h3>
                    <p className="text-[12px] text-ink-500">{t("所有监控任务的命中，按时间倒序")}</p>
                  </div>
                  <Button size="sm" onClick={() => void readAll(null)}><CheckCheck size={13} /> {t("全部标为已读")}</Button>
                </div>
              )}
              <div className="flex items-center gap-2 border-b border-ink-100 px-5 py-2">
                <Segmented
                  label={t("命中筛选")}
                  value={filter}
                  onChange={setFilter}
                  options={[{ value: "new", label: t("未读") }, { value: "all", label: t("全部") }, { value: "suppressed", label: t("AI 折叠") }, { value: "dismissed", label: t("不相关") }]}
                />
              </div>
              <HitList base={base} monitorId={selected?.id ?? null} filter={filter} refreshKey={refreshKey} showMonitor={!selected} onChanged={refreshAll} />
            </div>
          </div>
        )
      ) : null}

      {state.view === "search" && meta.data ? (
        <SearchView base={base} initialQ={state.q} onQuery={(q) => setState((s) => ({ ...s, q }))} onSave={(rule, q) => setEditor({ kind: "rule", rule, name: q.slice(0, 40) })} />
      ) : null}

      {state.view === "sources" && site ? <SourceManager notify={notify} onChanged={() => meta.reload()} /> : null}

      {picking ? <TemplatePicker onClose={() => setPicking(false)} onPick={(tpl) => { setPicking(false); setEditor(tpl ? { kind: "template", template: tpl } : { kind: "blank" }); }} /> : null}
      {editor && meta.data ? <MonitorEditor base={base} meta={meta.data} seed={editor} onClose={() => setEditor(null)} onSaved={onSaved} /> : null}
    </div>
  );
}

function MonitorHeader({ m, onEdit, onRun, onReadAll, onDelete }: { m: MonitorView; onEdit: () => void; onRun: () => void; onReadAll: () => void; onDelete: () => void }) {
  const failing = m.tasks.filter((tk) => tk.failStreak > 0).length;
  return (
    <div className="border-b border-ink-100 px-5 py-3">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <h3 className="flex items-center gap-2 text-[15px] font-semibold text-ink-950">
            {m.name}
            {!m.enabled ? <Badge>{t("已停用")}</Badge> : null}
          </h3>
          {m.description ? <p className="text-[12px] text-ink-500">{m.description}</p> : null}
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <Button size="sm" onClick={onEdit}><Pencil size={13} /> {t("编辑")}</Button>
          {m.tasks.length ? <Button size="sm" onClick={onRun} disabled={!m.enabled}><Play size={13} /> {t("立即搜索")}</Button> : null}
          <Button size="sm" onClick={onReadAll}><CheckCheck size={13} /> {t("全部已读")}</Button>
          <Button size="sm" variant="danger" aria-label={t("删除监控任务")} onClick={onDelete}><Trash2 size={13} /></Button>
        </div>
      </div>
      <dl className="mt-2.5 grid gap-x-6 gap-y-1 text-[12px] sm:grid-cols-2">
        <div className="flex gap-2"><dt className="shrink-0 text-ink-400">{t("规则")}</dt><dd className="min-w-0 text-ink-700">{describeRule(m.rule)}</dd></div>
        <div className="flex gap-2"><dt className="shrink-0 text-ink-400">{t("来源")}</dt><dd className="text-ink-700">{m.sources.mode === "all" ? t("全部来源") : m.sources.mode === "include" ? t("只看 {n} 个源", { n: m.sources.ids.length }) : t("排除 {n} 个源", { n: m.sources.ids.length })}</dd></div>
        <div className="flex gap-2"><dt className="shrink-0 text-ink-400">{t("搜索")}</dt><dd className="text-ink-700">{m.tasks.length ? t("{n} 个任务 · 每 {interval}", { n: m.tasks.length, interval: formatInterval(m.search.intervalSec) }) : t("未开启主动搜索")}</dd></div>
        <div className="flex gap-2"><dt className="shrink-0 text-ink-400">{t("通知")}</dt><dd className="text-ink-700">{notifySummary(m)}{m.ai.enabled ? ` · ${t("AI ≥ {n} 分", { n: m.ai.minScore })}` : ""}</dd></div>
      </dl>
      {m.tasks.length ? (
        <details className="mt-2.5 group/tasks" open={failing > 0}>
          <summary className="flex cursor-pointer list-none items-center gap-1 text-[12px] text-ink-500 hover:text-ink-950">
            <ChevronRight size={13} className="transition-transform group-open/tasks:rotate-90" />
            {t("主动搜索任务")}
            {failing ? <Badge tone="bad">{t("{n} 个失败", { n: failing })}</Badge> : <Badge tone="good">{t("正常")}</Badge>}
          </summary>
          <div className="mt-2 overflow-x-auto">
            <table className="w-full min-w-[640px] text-left text-[12px]">
              <thead className="text-[11px] text-ink-400">
                <tr><th className="py-1 pr-3 font-normal">{t("搜索源")}</th><th className="pr-3 font-normal">{t("搜索词")}</th><th className="pr-3 font-normal">{t("状态")}</th><th className="pr-3 font-normal">{t("上次")}</th><th className="pr-3 font-normal">{t("下次")}</th><th className="font-normal">{t("抓取 / 新增 / 命中")}</th></tr>
              </thead>
              <tbody className="divide-y divide-ink-100">
                {m.tasks.map((tk) => (
                  <tr key={tk.id}>
                    <td className="py-1.5 pr-3 text-ink-700">{t(tk.providerLabel)}</td>
                    <td className="pr-3 text-ink-950">{tk.query}</td>
                    <td className="pr-3">
                      {tk.lastStatus === "ok" ? <Badge tone="good">{t("成功")}</Badge> : tk.lastStatus === "failed" ? <Badge tone="bad" title={tk.lastError ?? ""}>{t("失败 ×{n}", { n: tk.failStreak })}</Badge> : <Badge>{t("等待首次运行")}</Badge>}
                    </td>
                    <td className="pr-3 text-ink-500">{relativeTime(tk.lastRunAt) || "—"}</td>
                    <td className="pr-3 text-ink-500">{relativeTime(tk.nextRunAt)}</td>
                    <td className="font-mono tabular-nums text-ink-600">{tk.lastFetched} / {tk.lastNew} / {tk.lastHits}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {m.tasks.some((tk) => tk.lastError) ? (
              <ul className="mt-1.5 space-y-0.5 text-[11px] text-alert">
                {m.tasks.filter((tk) => tk.lastError).map((tk) => <li key={tk.id}>{t(tk.providerLabel)}「{tk.query}」：{tk.lastError}</li>)}
              </ul>
            ) : null}
          </div>
        </details>
      ) : null}
    </div>
  );
}

function SearchView({ base, initialQ, onQuery, onSave }: { base: string; initialQ: string; onQuery: (q: string) => void; onSave: (rule: RuleNode, q: string) => void }) {
  const [q, setQ] = useState(initialQ);
  const [days, setDays] = useState("30");
  const [sort, setSort] = useState<"relevance" | "time">("relevance");
  const [res, setRes] = useState<SearchResponse | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [submitted, setSubmitted] = useState(initialQ);

  const run = useCallback(async (query: string) => {
    if (!query.trim()) return;
    setBusy(true);
    setError(null);
    try {
      setRes(await radarFetch<SearchResponse>(`${base}/search?q=${encodeURIComponent(query.trim())}&days=${days}&sort=${sort}&limit=50`));
      setSubmitted(query.trim());
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }, [base, days, sort]);

  useEffect(() => {
    if (submitted) void run(submitted);
    // 切换时间范围/排序时用上次提交的词重查
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [days, sort]);

  const examples = useMemo(() => [t("华为 发布会"), "\"claude code\"", t("openai -招聘"), t("title:漏洞 CVE")], []);

  return (
    <div className="rounded-lg border border-ink-200">
      <form
        className="flex flex-wrap items-center gap-2 border-b border-ink-100 px-5 py-3"
        onSubmit={(e) => {
          e.preventDefault();
          onQuery(q.trim());
          void run(q);
        }}
      >
        <div className="relative min-w-64 flex-1">
          <Search size={14} className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-ink-400" />
          <input className={`${INPUT} pl-8`} value={q} onChange={(e) => setQ(e.target.value)} placeholder={t("在已收录的全部内容里检索，简繁体通用")} aria-label={t("检索词")} />
        </div>
        <select className={SELECT} value={days} onChange={(e) => setDays(e.target.value)} aria-label={t("时间范围")}>
          <option value="1">{t("最近 1 天")}</option>
          <option value="7">{t("最近 7 天")}</option>
          <option value="30">{t("最近 30 天")}</option>
          <option value="all">{t("全部时间")}</option>
        </select>
        <Segmented label={t("排序")} value={sort} onChange={setSort} options={[{ value: "relevance", label: t("相关度") }, { value: "time", label: t("时间") }]} />
        <Button type="submit" variant="primary" disabled={busy || !q.trim()}>{busy ? <Loader2 size={13} className="animate-spin" /> : <Search size={13} />} {t("检索")}</Button>
      </form>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 px-5 py-2 text-[11px] text-ink-500">
        <span>{t("空格 = 同时包含 · \"短语\" · -排除 · title:只搜标题")}</span>
        {examples.map((ex) => (
          <button key={ex} type="button" className="rounded bg-canvas px-1.5 py-0.5 font-mono text-ink-600 hover:text-accent" onClick={() => { setQ(ex); onQuery(ex); void run(ex); }}>{ex}</button>
        ))}
      </div>
      {error ? <div className="px-5 pb-3"><Notice tone="bad">{error}</Notice></div> : null}
      {res ? (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2 border-y border-ink-100 bg-canvas px-5 py-2 text-[12px] text-ink-600">
            <span>
              {t("共 {n} 条", { n: res.total })} · {t("{ms} ms", { ms: res.elapsedMs })} · {res.usesIndex ? t("全文索引") : t("顺序扫描最近 {n} 条", { n: res.scanned })}
              {res.truncated ? ` · ${t("结果可能不完整，可缩小时间范围或用更长的词")}` : ""}
            </span>
            {res.rule ? <Button size="sm" onClick={() => onSave(res.rule!, submitted)}><Radar size={13} /> {t("保存为监控任务")}</Button> : null}
          </div>
          {res.items.length === 0 ? (
            <Empty icon={<Search size={26} />} title={t("没有找到")}>{t("换个说法试试，或保存为监控任务，让雷达持续帮你盯着以后出现的内容。")}</Empty>
          ) : (
            <ul className="divide-y divide-ink-100">
              {res.items.map((r) => (
                <li key={r.item.id} className="px-5 py-3">
                  <a href={r.item.url} target="_blank" rel="noreferrer noopener" className="text-[14px] font-medium leading-snug text-ink-950 hover:text-accent">
                    <Highlight text={r.item.title} ranges={r.item.titleRanges} />
                  </a>
                  {r.item.snippet ? <p className="mt-1 line-clamp-2 text-[12px] leading-relaxed text-ink-500"><Highlight text={r.item.snippet} ranges={r.item.snippetRanges} /></p> : null}
                  <p className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px] text-ink-500">
                    <span className="text-ink-600">{r.item.sourceName}</span>
                    <span aria-hidden>·</span>
                    <span>{relativeTime(r.item.publishedAt ?? r.item.seenAt)}</span>
                    {r.matchedTerms.slice(0, 4).map((term) => <span key={term} className="rounded bg-code-subtle px-1 text-code">{term}</span>)}
                  </p>
                </li>
              ))}
            </ul>
          )}
        </>
      ) : !busy ? (
        <Empty icon={<Search size={26} />} title={t("检索全部已收录内容")}>{t("和监控规则用同一套匹配逻辑：找到满意的结果后，可以一键保存成监控任务，以后的新内容会自动推给你。")}</Empty>
      ) : null}
    </div>
  );
}

function TemplateGrid({ onPick }: { onPick: (tpl: (typeof TEMPLATES)[number] | null) => void }) {
  return (
    <div className="grid gap-2 border-t border-ink-100 p-4 sm:grid-cols-2 xl:grid-cols-3">
      {TEMPLATES.map((tpl) => (
        <button key={tpl.key} type="button" onClick={() => onPick(tpl)} className="rounded-md border border-ink-200 p-3 text-left transition-colors hover:border-brand-border hover:bg-brand-subtle/40">
          <p className="text-[13px] font-medium text-ink-950">{tpl.title}</p>
          <p className="mt-0.5 text-[12px] leading-relaxed text-ink-500">{tpl.description}</p>
        </button>
      ))}
      <button type="button" onClick={() => onPick(null)} className="flex items-center justify-center gap-1.5 rounded-md border border-dashed border-ink-300 p-3 text-[13px] text-ink-600 transition-colors hover:border-accent hover:text-accent">
        <Plus size={14} /> {t("空白任务")}
      </button>
    </div>
  );
}

function TemplatePicker({ onClose, onPick }: { onClose: () => void; onPick: (tpl: (typeof TEMPLATES)[number] | null) => void }) {
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onCloseRef.current(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center sm:items-center sm:p-4" role="dialog" aria-modal="true" aria-label={t("选择模板")}>
      <button type="button" aria-label={t("关闭")} className="backdrop-enter absolute inset-0 bg-overlay backdrop-blur-[1px]" onClick={onClose} />
      <div className="pop-enter relative w-full max-w-3xl rounded-t-xl bg-surface shadow-2xl sm:rounded-xl">
        <div className="border-b border-ink-200 px-5 py-3">
          <h2 className="text-[15px] font-semibold text-ink-950">{t("选择一个起点")}</h2>
          <p className="text-[12px] text-ink-500">{t("模板只是预填关键词和推送节奏，打开后可以随意修改。")}</p>
        </div>
        <TemplateGrid onPick={onPick} />
      </div>
    </div>
  );
}
