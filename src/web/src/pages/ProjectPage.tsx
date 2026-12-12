import { useEffect, useMemo, useState } from "react";
import { ChevronRight, Download, FilePlus2, FileText, LoaderCircle, Play, Search } from "lucide-react";
import type { MentionView, Paged, ProjectStats, ProjectView, SentimentLabel, SourceView } from "../../../shared/types.ts";
import { PLATFORM_LABEL, PLATFORMS } from "../../../shared/types.ts";
import { api, qs } from "../lib/api.ts";
import { useApi, useDebounced } from "../lib/hooks.ts";
import { fmtAgo, fmtNum, fmtTime } from "../lib/format.ts";
import { replaceQuery, useQueryNavigation, type ProjectTab } from "../lib/router.ts";
import { BarList, ShareBar, Waveform } from "../charts.tsx";
import { MentionDrawer, MentionRow, useMentionNav } from "../components/Mentions.tsx";
import { ManualEntryDialog } from "../components/ManualEntry.tsx";
import { Button, Empty, ErrorNote, Pager, Panel, STATUS_META, Segmented, Spinner, StatusMark, Toggle, cx, projectStatus, useToast, type Tone } from "../ui.tsx";
import { ResultsManager } from "./Results.tsx";
import { RunsPage } from "./Runs.tsx";
import { BriefsPage, GenerateBriefDialog } from "./Briefs.tsx";
import { useProjects } from "../App.tsx";

const RANGES = [
  { value: 7, label: "7 天" },
  { value: 30, label: "30 天" },
  { value: 90, label: "90 天" },
];

type Filters = {
  label: SentimentLabel | "pending" | "irrelevant" | "";
  platform: string;
  risk: string;
  source: string;
  state: string;
  q: string;
  sort: "published" | "matched" | "score";
  fold: boolean;
};

function readFilters(q: URLSearchParams): Filters {
  const label = q.get("label") ?? "";
  return {
    label: ["positive", "neutral", "negative", "pending", "irrelevant"].includes(label) ? (label as Filters["label"]) : "",
    platform: q.get("platform") ?? "",
    risk: q.get("risk") ?? "",
    source: q.get("source") ?? "",
    state: q.get("state") ?? "",
    q: q.get("q") ?? "",
    sort: (["published", "matched", "score"].includes(q.get("sort") ?? "") ? q.get("sort") : "published") as Filters["sort"],
    fold: q.get("fold") !== "0",
  };
}

const TABS: { key: ProjectTab | "edit"; label: string; path: (id: number) => string }[] = [
  { key: "board", label: "舆情看板", path: (id) => `/p/${id}` },
  { key: "results", label: "采集结果", path: (id) => `/p/${id}/results` },
  { key: "runs", label: "采集记录", path: (id) => `/p/${id}/runs` },
  { key: "briefs", label: "舆情简报", path: (id) => `/p/${id}/briefs` },
  { key: "edit", label: "项目设置", path: (id) => `/p/${id}/edit` },
];

/** 项目后台：头部信息 + 标签页（舆情看板 / 采集结果 / 采集记录 / 项目设置） */
export function ProjectPage({ id, tab, query }: { id: number; tab: ProjectTab; query: URLSearchParams }) {
  const project = useApi<ProjectView>(`/api/projects/${id}`, { refreshMs: 30_000 });
  // 采集中：每 4 秒刷新一次项目状态
  const running = project.data?.running ?? false;
  useEffect(() => {
    if (!running) return;
    const t = setInterval(() => void project.reload(), 4_000);
    return () => clearInterval(t);
  }, [running]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!project.data) return project.error ? <ErrorNote message={project.error} onRetry={() => void project.reload()} /> : <Spinner />;
  const p = project.data;
  return (
    <div className="max-w-[1360px]">
      <ProjectHeader project={p} tab={tab} onChanged={() => void project.reload()} />
      {tab === "board" && <ProjectBoard p={p} query={query} />}
      {tab === "results" && <ResultsManager projectId={id} query={query} />}
      {tab === "runs" && <RunsPage projectId={id} />}
      {tab === "briefs" && <BriefsPage projectId={id} />}
    </div>
  );
}

/** 项目页头部：名称、状态、关键词、采集情况、立即采集，以及标签页导航。项目设置页也用它。 */
export function ProjectHeader({ project: p, tab, onChanged }: { project: ProjectView; tab: ProjectTab | "edit"; onChanged: () => void }) {
  const toast = useToast();
  const { reload: reloadProjects } = useProjects();
  const [briefOpen, setBriefOpen] = useState(false);
  const runNow = async () => {
    try {
      await api.post(`/api/projects/${p.id}/run`);
      toast("开始采集，完成后列表会自动刷新");
      onChanged();
      void reloadProjects();
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), "error");
    }
  };
  return (
    <>
      <header className="mb-4 flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-3">
            <h1 className="text-[26px] leading-tight font-bold">{p.name}</h1>
            <ProjectStatusBadge project={p} />
          </div>
          <p className="mt-1.5 flex flex-wrap items-center gap-x-1.5 gap-y-1 text-[13px] text-ink-2">
            <span className="text-ink-3">关键词</span>
            {p.keywords.slice(0, 8).map((k) => (
              <span key={k} className="rounded bg-sign-wash px-1.5 py-0.5 text-ink" title={k.length > 24 ? k.slice(0, 200) : undefined}>
                {k.length > 24 ? `${k.slice(0, 24)}…` : k}
              </span>
            ))}
            {p.keywords.length > 8 && (
              <a href={`#/p/${p.id}/edit`} className="text-ink-3 no-underline hover:text-ink hover:underline">
                等 {p.keywords.length} 条
              </a>
            )}
            {p.excludeWords.length > 0 && (
              <span className="ml-1 text-ink-3">
                排除 {p.excludeWords.slice(0, 3).map((w) => (w.length > 20 ? `${w.slice(0, 20)}…` : w)).join("、")}
                {p.excludeWords.length > 3 ? ` 等 ${p.excludeWords.length} 条` : ""}
              </span>
            )}
          </p>
          <p className="mt-1.5 text-[13px] text-ink-3">
            每 {p.intervalHours} 小时采集一次
            {p.lastRunAt ? `，上次 ${fmtAgo(p.lastRunAt)}` : "，还没采集过"}
            {p.nextRunAt && p.enabled && !p.running ? `，下次 ${fmtTime(p.nextRunAt)}` : ""}
            {!p.enabled && "，已停用"}
            {p.lastStatus === "failed" && p.lastError && <span className="text-high">（上次失败：{p.lastError}）</span>}
            {p.lastStatus === "partial" && p.lastError && <span className="text-ink-2">（部分源失败：{p.lastError}）</span>}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button icon={<FileText className="size-4" aria-hidden />} onClick={() => setBriefOpen(true)}>
            生成简报
          </Button>
          <Button variant="primary" busy={p.running} icon={<Play className="size-4" aria-hidden />} onClick={() => void runNow()}>
            {p.running ? "采集中" : "立即采集"}
          </Button>
        </div>
      </header>
      <GenerateBriefDialog open={briefOpen} onClose={() => setBriefOpen(false)} projectId={p.id} />
      <nav aria-label="项目页面" className="no-scrollbar mb-5 flex gap-1 overflow-x-auto border-b border-line">
        {TABS.map((t) => {
          const on = t.key === tab;
          return (
            <a
              key={t.key}
              href={`#${t.path(p.id)}`}
              aria-current={on ? "page" : undefined}
              className={cx("-mb-px border-b-2 px-3.5 py-2 text-[14px] whitespace-nowrap no-underline transition-colors", on ? "border-btn font-semibold text-ink" : "border-transparent text-ink-2 hover:text-ink")}
            >
              {t.label}
            </a>
          );
        })}
      </nav>
    </>
  );
}

/** 项目头部状态徽章：预警/关注/已停用可点击，直接定位到对应高风险/差评列表或项目设置 */
function ProjectStatusBadge({ project: p }: { project: ProjectView }) {
  const status = projectStatus(p);
  const m = STATUS_META[status];
  const Icon = m.icon;
  const scrollToList = () => {
    window.setTimeout(() => {
      document.getElementById("list-title")?.scrollIntoView({ behavior: "smooth", block: "start" });
    }, 80);
  };

  if (status === "alert") {
    return (
      <a
        href={`#/p/${p.id}?days=7&risk=high`}
        onClick={scrollToList}
        title="点击查看近 7 天高风险舆情"
        className="inline-flex items-center gap-1 rounded-full border border-high/30 bg-high/10 px-2.5 py-0.5 text-[13px] font-medium text-high no-underline transition-colors hover:bg-high/15"
      >
        <Icon className="size-3.5 shrink-0" aria-hidden />
        <span>
          预警 · 近 7 天 <span className="tnum font-semibold">{fmtNum(p.stats.week.highRisk)}</span> 条高风险
        </span>
        <ChevronRight className="size-3.5 shrink-0 opacity-75" aria-hidden />
      </a>
    );
  }

  if (status === "watch") {
    return (
      <a
        href={`#/p/${p.id}?days=7&label=negative`}
        onClick={scrollToList}
        title="点击查看近 7 天差评舆情"
        className="inline-flex items-center gap-1 rounded-full border border-mid/35 bg-mid/10 px-2.5 py-0.5 text-[13px] font-medium text-mid no-underline transition-colors hover:bg-mid/15"
      >
        <Icon className="size-3.5 shrink-0" aria-hidden />
        <span>
          关注 · 近 7 天 <span className="tnum font-semibold">{fmtNum(p.stats.week.negative)}</span> 条差评
        </span>
        <ChevronRight className="size-3.5 shrink-0 opacity-75" aria-hidden />
      </a>
    );
  }

  if (status === "off") {
    return (
      <a
        href={`#/p/${p.id}/edit`}
        title="项目已停用，点击前往项目设置重新启用"
        className="inline-flex items-center gap-1 rounded-full border border-line-strong bg-sunken px-2.5 py-0.5 text-[13px] text-ink-2 no-underline transition-colors hover:border-ink-3 hover:text-ink"
      >
        <Icon className="size-3.5 shrink-0 text-ink-3" aria-hidden />
        <span>已停用</span>
        <ChevronRight className="size-3.5 shrink-0 opacity-70" aria-hidden />
      </a>
    );
  }

  return <StatusMark status={status} />;
}

/** 舆情看板：时间范围、口碑波形、情感占比、分布、舆情列表 */
function ProjectBoard({ p, query }: { p: ProjectView; query: URLSearchParams }) {
  const id = p.id;
  const [days, setDays] = useState<number>(() => (RANGES.some((r) => r.value === Number(query.get("days"))) ? Number(query.get("days")) : 30));
  const [filters, setFilters] = useState<Filters>(() => readFilters(query));
  const [page, setPage] = useState(1);
  const [manualOpen, setManualOpen] = useState(false);
  const q = useDebounced(filters.q, 350);
  const stats = useApi<ProjectStats>(`/api/projects/${id}/stats?days=${days}`, { refreshMs: 60_000 });
  const sources = useApi<SourceView[]>("/api/sources");

  const listPath = `/api/projects/${id}/mentions${qs({
    days,
    label: filters.label && filters.label !== "irrelevant" ? filters.label : undefined,
    relevance: filters.label === "irrelevant" ? "irrelevant" : undefined,
    platform: filters.platform,
    risk: filters.risk,
    source: filters.source,
    state: filters.state,
    q,
    sort: filters.sort,
    fold: filters.fold ? undefined : "0",
    page,
    pageSize: 30,
  })}`;
  const list = useApi<Paged<MentionView>>(listPath, { refreshMs: 60_000 });
  const { openId, setOpenId, nav } = useMentionNav(list.data, setPage);

  useEffect(() => {
    replaceQuery({ days: days === 30 ? null : days, label: filters.label, platform: filters.platform, risk: filters.risk, source: filters.source, state: filters.state, q, sort: filters.sort === "published" ? null : filters.sort, fold: filters.fold ? null : "0" });
  }, [days, filters, q]);

  // 停留在本项目时点了带筛选的链接（例如「最新差评」）：重新读取地址里的筛选条件
  useQueryNavigation(query, (q2) => {
    setFilters(readFilters(q2));
    const d = Number(q2.get("days"));
    setDays(RANGES.some((r) => r.value === d) ? d : 30);
    setPage(1);
  });

  // 采集结束后刷新统计与列表
  const running = p.running;
  useEffect(() => {
    if (!running) return;
    return () => {
      void stats.reload();
      void list.reload();
    };
  }, [running]); // eslint-disable-line react-hooks/exhaustive-deps

  const setFilter = <K extends keyof Filters>(key: K, value: Filters[K]) => {
    setFilters((f) => ({ ...f, [key]: (f[key] === value && key !== "q" && key !== "fold" ? (key === "sort" ? "published" : "") : value) as Filters[K] }));
    setPage(1);
  };

  const updateRow = (v: MentionView) => {
    if (!list.data) return;
    list.setData({ ...list.data, items: list.data.items.map((m) => (m.id === v.id ? v : m)) });
  };

  const sourceName = useMemo(() => new Map((sources.data ?? []).map((s) => [s.id, s.name])), [sources.data]);

  const s = stats.data;

  return (
    <div>

      <div className="mb-4 flex flex-wrap items-center gap-3">
        <Segmented
          label="时间范围"
          value={days}
          options={RANGES}
          onChange={(v) => {
            setDays(v);
            setPage(1);
          }}
        />
        <span className="text-[13px] text-ink-3">按发布时间统计，下面的图表和列表都按这个范围</span>
        {stats.loading && s && <LoaderCircle className="size-4 animate-spin text-ink-3" aria-label="刷新中" />}
        <a
          href={`/api/projects/${id}/export.xlsx${qs({ days, label: filters.label && filters.label !== "irrelevant" ? filters.label : undefined, platform: filters.platform, risk: filters.risk, source: filters.source, q })}`}
          title="Excel：地市、发布媒体、舆情等级、阅读量、互动量、原文链接、正文……"
          className="ml-auto inline-flex h-8 items-center gap-1.5 rounded-md border border-line-strong bg-panel px-3 text-[13px] font-medium text-ink no-underline hover:border-ink-3"
        >
          <Download className="size-3.5" aria-hidden />
          导出 Excel
        </a>
        <a
          href={`/api/projects/${id}/export.csv${qs({ days, label: filters.label && filters.label !== "irrelevant" ? filters.label : undefined, platform: filters.platform, risk: filters.risk, source: filters.source, q })}`}
          className="inline-flex h-8 items-center rounded-md px-2 text-[13px] text-ink-2 no-underline hover:bg-sunken hover:text-ink"
        >
          CSV
        </a>
        <button
          type="button"
          onClick={() => setManualOpen(true)}
          title="采集源没抓到的重要帖子、公众号文章，粘贴链接或标题正文补进来"
          className="inline-flex h-8 items-center gap-1.5 rounded-md border border-line-strong bg-panel px-3 text-[13px] font-medium text-ink hover:border-ink-3"
        >
          <FilePlus2 className="size-3.5" aria-hidden />
          补录舆情
        </button>
      </div>

      {s ? (
        <div className="mb-6 grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-3">
          <Panel className="md:col-span-2" title="口碑波形" actions={<span className="text-[13px] text-ink-3">每天一柱，好评向上、差评向下</span>}>
            <div className={stats.loading ? "opacity-60 transition-opacity" : ""}>
              <Waveform daily={s.daily} height={days > 30 ? 180 : 200} label={`${p.name} 近 ${s.days} 天口碑`} />
            </div>
          </Panel>
          <Panel title="情感占比">
            <p className="mb-3 text-[14px] text-ink-2">
              相关舆情 <span className="num text-[20px] font-semibold text-ink">{fmtNum(s.relevant)}</span> 条
              {s.avgScore !== null && (
                <>
                  ，平均 <span className="num text-[20px] font-semibold text-ink">{s.avgScore.toFixed(1)}</span> 分
                </>
              )}
              {s.risks.high > 0 && (
                <>
                  ，高风险 <span className="num font-semibold text-high">{s.risks.high}</span> 条
                </>
              )}
            </p>
            <ShareBar counts={s.labels} active={(filters.label || null) as Tone | null} onPick={(t) => setFilter("label", t as Filters["label"])} />
            {s.irrelevant > 0 && (
              <button type="button" onClick={() => setFilter("label", "irrelevant")} className="mt-3 text-[13px] text-ink-3 underline-offset-2 hover:text-ink hover:underline">
                另有 {s.irrelevant} 条被判为与本项目无关
              </button>
            )}
          </Panel>
          <Panel title="平台">
            <BarList rows={s.platforms.map((r) => ({ key: r.platform, label: PLATFORM_LABEL[r.platform], count: r.count, negative: r.negative }))} activeKey={filters.platform} onPick={(k) => setFilter("platform", k)} />
          </Panel>
          <Panel title="类别">
              <BarList rows={s.categories.slice(0, 6).map((r) => ({ key: r.category, label: r.category, count: r.count, negative: r.negative }))} emptyText="AI 研判后会按类别归类" />
          </Panel>
          <Panel title="来源">
              <BarList rows={s.sources.slice(0, 6).map((r) => ({ key: r.sourceId, label: r.sourceName, count: r.count, negative: r.negative }))} activeKey={filters.source} onPick={(k) => setFilter("source", k)} />
          </Panel>
        </div>
      ) : stats.error ? (
        <ErrorNote message={stats.error} onRetry={() => void stats.reload()} />
      ) : (
        <Spinner />
      )}

      <section aria-labelledby="list-title" className="rounded-lg border border-line bg-panel">
        <header className="flex flex-wrap items-center gap-2 border-b border-line px-4 py-3">
          <h2 id="list-title" className="mr-2 text-[15px] font-semibold">
            舆情列表 {list.data && <span className="tnum font-normal text-ink-3">（{fmtNum(list.data.total)}）</span>}
          </h2>
          <select aria-label="情感" className="field !w-auto !py-1 text-[13px]" value={filters.label} onChange={(e) => setFilter("label", e.target.value as Filters["label"])}>
            <option value="">全部情感</option>
            <option value="negative">差评</option>
            <option value="neutral">中评</option>
            <option value="positive">好评</option>
            <option value="pending">待研判</option>
            <option value="irrelevant">不相关</option>
          </select>
          <select aria-label="平台" className="field !w-auto !py-1 text-[13px]" value={filters.platform} onChange={(e) => setFilter("platform", e.target.value)}>
            <option value="">全部平台</option>
            {PLATFORMS.map((k) => (
              <option key={k} value={k}>
                {PLATFORM_LABEL[k]}
              </option>
            ))}
          </select>
          <select aria-label="风险" className="field !w-auto !py-1 text-[13px]" value={filters.risk} onChange={(e) => setFilter("risk", e.target.value)}>
            <option value="">全部风险</option>
            <option value="high">高风险</option>
            <option value="medium">中风险</option>
            <option value="low">低风险</option>
          </select>
          <select aria-label="来源" className="field !w-auto max-w-[10em] !py-1 text-[13px]" value={filters.source} onChange={(e) => setFilter("source", e.target.value)}>
            <option value="">全部来源</option>
            {(sources.data ?? []).map((src) => (
              <option key={src.id} value={src.id}>
                {src.name}
              </option>
            ))}
          </select>
          <select aria-label="排序" className="field !w-auto !py-1 text-[13px]" value={filters.sort} onChange={(e) => setFilter("sort", e.target.value as Filters["sort"])}>
            <option value="published">按发布时间</option>
            <option value="matched">按入库时间</option>
            <option value="score">差评优先</option>
          </select>
          <label className="relative min-w-[10em] flex-1">
            <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-ink-3" aria-hidden />
            <input value={filters.q} onChange={(e) => setFilter("q", e.target.value)} placeholder="搜标题、摘要、来源" aria-label="搜索舆情" className="field !py-1 !pl-8 text-[13px]" />
          </label>
          <label className="flex items-center gap-2 text-[13px] text-ink-2">
            <Toggle checked={filters.state === "new"} onChange={(v) => setFilter("state", v ? "new" : "")} label="只看未读" />
            只看未读
          </label>
          <label className="flex items-center gap-2 text-[13px] text-ink-2" title="同一篇报道被多家媒体转载时只显示一条">
            <Toggle checked={filters.fold} onChange={(v) => setFilter("fold", v)} label="折叠转载" />
            折叠转载
          </label>
        </header>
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
            <Empty title={hasFilter(filters) ? "没有符合条件的舆情" : "这个时间范围内还没有舆情"}>
              {hasFilter(filters) ? "换个筛选条件试试，或者把时间范围放宽。" : p.lastRunAt ? "可以放宽时间范围，或者检查关键词是否太窄。" : "保存项目后会立即采集一轮，几分钟后回来看看。"}
            </Empty>
          </div>
        )}
        {list.data && list.data.items.length > 0 && (
          <ul className={`list-none divide-y divide-line p-0 ${list.loading ? "opacity-60 transition-opacity" : ""}`}>
            {list.data.items.map((m) => (
              <MentionRow key={m.id} m={m} onChange={updateRow} onOpen={() => setOpenId(m.id)} />
            ))}
          </ul>
        )}
        {list.data && (
          <footer className="flex items-center justify-between border-t border-line px-4 py-2.5">
            <span className="text-[13px] text-ink-3">{filters.source && sourceName.get(filters.source) ? `来源：${sourceName.get(filters.source)}` : ""}</span>
            <Pager page={list.data.page} pageSize={list.data.pageSize} total={list.data.total} onPage={setPage} />
          </footer>
        )}
      </section>

      <ManualEntryDialog
        open={manualOpen}
        onClose={() => setManualOpen(false)}
        projectId={id}
        onDone={(r) => {
          setManualOpen(false);
          void list.reload();
          void stats.reload();
          setOpenId(r.mentionId);
        }}
      />

      <MentionDrawer
        id={openId}
        nav={nav}
        onClose={() => setOpenId(null)}
        onChange={(v) => {
          updateRow(v);
          void stats.reload();
        }}
        onBulkChange={() => {
          void list.reload();
          void stats.reload();
        }}
      />
    </div>
  );
}

function hasFilter(f: Filters): boolean {
  return Boolean(f.label || f.platform || f.risk || f.source || f.state || f.q);
}
