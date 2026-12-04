import { useEffect, useMemo, useRef, useState } from "react";
import { Braces, Loader2, Send, Sparkles, Wand2, X } from "lucide-react";
import {
  EMPTY_SIMPLE_RULE,
  ruleToSimple,
  simpleToRule,
  suggestQueries,
  validateRule,
  type RuleGroup,
  type RuleNode,
  type SimpleRule,
  type SourceScope,
} from "../../../shared/radar-rule.ts";
import {
  DEFAULT_MONITOR_AI,
  DEFAULT_MONITOR_NOTIFY,
  DEFAULT_MONITOR_SEARCH,
  type MonitorAi,
  type MonitorNotify,
  type MonitorSearch,
} from "../../../shared/radar-types.ts";
import { t } from "../lib/i18n.ts";
import { ApiError, formatInterval, radarFetch, relativeTime, useDebounced, type MonitorView, type PreviewResult, type RadarMeta, type SaveResponse } from "./api.ts";
import { RuleBuilder } from "./RuleBuilder.tsx";
import type { MonitorTemplate } from "./templates.ts";
import { Badge, Button, Field, Highlight, INPUT, Notice, SELECT, Section, Segmented, TEXTAREA, TagInput, Toggle } from "./ui.tsx";

export type EditorSeed =
  | { kind: "edit"; monitor: MonitorView }
  | { kind: "template"; template: MonitorTemplate }
  | { kind: "rule"; rule: RuleNode; name: string }
  | { kind: "blank" };

type Draft = {
  name: string;
  description: string;
  enabled: boolean;
  mode: "simple" | "advanced";
  simple: SimpleRule;
  advanced: RuleGroup;
  sources: SourceScope;
  search: MonitorSearch;
  ai: MonitorAi;
  notify: MonitorNotify & { clearWebhookSecret?: boolean; hasWebhookSecret?: boolean };
  backfillDays: number;
};

function asGroup(rule: RuleNode): RuleGroup {
  return rule.type === "group" && !rule.not ? rule : { type: "group", op: "and", children: [rule] };
}

function initialDraft(seed: EditorSeed): Draft {
  const base: Draft = {
    name: "",
    description: "",
    enabled: true,
    mode: "simple",
    simple: { ...EMPTY_SIMPLE_RULE },
    advanced: asGroup(simpleToRule(EMPTY_SIMPLE_RULE)),
    sources: { mode: "all", ids: [] },
    search: { ...DEFAULT_MONITOR_SEARCH },
    ai: { ...DEFAULT_MONITOR_AI },
    notify: { ...DEFAULT_MONITOR_NOTIFY, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "Asia/Shanghai" },
    backfillDays: 7,
  };
  if (seed.kind === "edit") {
    const m = seed.monitor;
    const simple = ruleToSimple(m.rule);
    return {
      ...base,
      name: m.name,
      description: m.description,
      enabled: m.enabled,
      mode: simple ? "simple" : "advanced",
      simple: simple ?? base.simple,
      advanced: asGroup(m.rule),
      sources: m.sources,
      search: m.search,
      ai: m.ai,
      notify: { ...m.notify, webhookSecret: "" },
      backfillDays: 0,
    };
  }
  if (seed.kind === "template") {
    const tpl = seed.template;
    return {
      ...base,
      name: tpl.name,
      description: tpl.description,
      simple: tpl.simple,
      advanced: asGroup(simpleToRule(tpl.simple)),
      search: { ...base.search, ...tpl.search, queries: [] },
      ai: { ...base.ai, ...tpl.ai },
      notify: { ...base.notify, ...tpl.notify },
    };
  }
  if (seed.kind === "rule") {
    const simple = ruleToSimple(seed.rule);
    return { ...base, name: seed.name, mode: simple ? "simple" : "advanced", simple: simple ?? base.simple, advanced: asGroup(seed.rule) };
  }
  return base;
}

const AGE_OPTIONS: { value: number | null; label: string }[] = [
  { value: null, label: "不限" },
  { value: 24, label: "24 小时内" },
  { value: 48, label: "48 小时内" },
  { value: 72, label: "3 天内" },
  { value: 168, label: "7 天内" },
  { value: 720, label: "30 天内" },
];

const GROUP_LABEL: Record<string, string> = { news: "新闻", community: "社区", code: "代码", video: "视频", external: "外部检索插件" };

export function MonitorEditor({ base, meta, seed, onClose, onSaved }: {
  base: string;
  meta: RadarMeta;
  seed: EditorSeed;
  onClose: () => void;
  onSaved: (res: SaveResponse, created: boolean) => void;
}) {
  const [draft, setDraft] = useState<Draft>(() => initialDraft(seed));
  const [saving, setSaving] = useState(false);
  const [errors, setErrors] = useState<string[]>([]);
  const [showJson, setShowJson] = useState(false);
  const [jsonText, setJsonText] = useState("");
  const [jsonError, setJsonError] = useState("");
  const [days, setDays] = useState(7);
  const [preview, setPreview] = useState<{ data: PreviewResult | null; loading: boolean; error: string | null }>({ data: null, loading: false, error: null });
  const [testState, setTestState] = useState<{ busy: boolean; message: string | null; ok: boolean }>({ busy: false, message: null, ok: true });
  const editing = seed.kind === "edit" ? seed.monitor : null;
  const nameRef = useRef<HTMLInputElement>(null);
  const set = <K extends keyof Draft>(key: K, value: Draft[K]) => setDraft((d) => ({ ...d, [key]: value }));
  // 父组件每 30 秒轮询会重渲染并换掉 onClose 的引用；用 ref 取最新值，避免重复聚焦抢走输入焦点
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    nameRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onCloseRef.current();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const rule: RuleNode = useMemo(() => (draft.mode === "simple" ? simpleToRule(draft.simple) : draft.advanced), [draft.mode, draft.simple, draft.advanced]);
  const validation = useMemo(() => validateRule(rule), [rule]);
  const ruleErrors = validation.ok ? [] : validation.errors.map((e) => e.message);
  const previewKey = useDebounced(JSON.stringify({ rule, sources: draft.sources, days }), 600);

  useEffect(() => {
    const parsed = JSON.parse(previewKey) as { rule: RuleNode; sources: SourceScope; days: number };
    if (!validateRule(parsed.rule).ok) {
      setPreview({ data: null, loading: false, error: null });
      return;
    }
    const ac = new AbortController();
    setPreview((p) => ({ ...p, loading: true, error: null }));
    radarFetch<PreviewResult>(`${base}/preview`, { method: "POST", json: { ...parsed, limit: 20 }, signal: ac.signal })
      .then((data) => setPreview({ data, loading: false, error: null }))
      .catch((err: unknown) => {
        if (!ac.signal.aborted) setPreview({ data: null, loading: false, error: err instanceof Error ? err.message : String(err) });
      });
    return () => ac.abort();
  }, [previewKey, base]);

  const switchMode = (mode: "simple" | "advanced") => {
    if (mode === draft.mode) return;
    if (mode === "advanced") {
      setDraft((d) => ({ ...d, mode, advanced: asGroup(simpleToRule(d.simple)) }));
      return;
    }
    const simple = ruleToSimple(draft.advanced);
    if (simple) setDraft((d) => ({ ...d, mode, simple }));
  };

  const providerInfo = useMemo(() => new Map(meta.providers.map((p) => [p.id, p])), [meta.providers]);
  const taskCount = draft.search.providers.length * draft.search.queries.length;
  const requestsPerDay = draft.search.providers.reduce((sum, id) => {
    const min = providerInfo.get(id)?.minIntervalSec ?? meta.quota.minIntervalSec;
    const interval = Math.max(draft.search.intervalSec, min, meta.quota.minIntervalSec);
    return sum + draft.search.queries.length * (86_400 / interval);
  }, 0);
  const intervalOptions = meta.intervalOptions.filter((s) => s >= meta.quota.minIntervalSec);
  const quiet = draft.notify.quietHours.split("-");
  const personal = meta.scope === "personal";

  const save = async () => {
    setErrors([]);
    if (!draft.name.trim()) {
      setErrors([t("请填写监控任务名称")]);
      nameRef.current?.focus();
      return;
    }
    if (!validation.ok) {
      setErrors(ruleErrors);
      return;
    }
    setSaving(true);
    try {
      const monitor = {
        name: draft.name.trim(),
        description: draft.description.trim(),
        enabled: draft.enabled,
        rule,
        sources: draft.sources,
        search: draft.search,
        ai: draft.ai,
        notify: draft.notify,
      };
      const payload = { monitor, backfillDays: draft.backfillDays };
      const res = editing
        ? await radarFetch<SaveResponse>(`${base}/monitors/${editing.id}`, { method: "PUT", json: payload })
        : await radarFetch<SaveResponse>(`${base}/monitors`, { method: "POST", json: payload });
      onSaved(res, !editing);
    } catch (err) {
      if (err instanceof ApiError && err.details.length) setErrors(err.details.map((d) => d.message));
      else setErrors([err instanceof Error ? err.message : String(err)]);
    } finally {
      setSaving(false);
    }
  };

  const testNotify = async () => {
    if (!editing) return;
    setTestState({ busy: true, message: null, ok: true });
    try {
      await radarFetch(`${base}/monitors/${editing.id}/test-notify`, { method: "POST" });
      setTestState({ busy: false, message: t("测试消息已发送（使用已保存的配置）"), ok: true });
    } catch (err) {
      setTestState({ busy: false, message: err instanceof Error ? err.message : String(err), ok: false });
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex" role="dialog" aria-modal="true" aria-label={editing ? t("编辑监控任务") : t("新建监控任务")}>
      <button type="button" aria-label={t("关闭")} className="backdrop-enter absolute inset-0 bg-overlay backdrop-blur-[1px]" onClick={onClose} />
      <div className="drawer-enter drawer-shadow relative ml-auto flex h-full w-full max-w-[1180px] flex-col border-ink-200 bg-surface sm:border-l">
        <header className="flex items-center justify-between gap-3 border-b border-ink-200 px-5 py-3">
          <div className="min-w-0">
            <h2 className="text-[16px] font-semibold text-ink-950">{editing ? t("编辑监控任务") : t("新建监控任务")}</h2>
            <p className="text-[12px] text-ink-500">{t("关键词决定「找什么」，信息源和主动搜索决定「去哪找」，通知决定「怎么告诉你」。")}</p>
          </div>
          <Button variant="ghost" aria-label={t("关闭")} onClick={onClose}><X size={16} /></Button>
        </header>

        <div className="grid min-h-0 flex-1 lg:grid-cols-[minmax(0,1fr)_380px]">
          <div className="min-h-0 overflow-y-auto">
            {errors.length ? (
              <div className="px-5 pt-4">
                <Notice tone="bad">
                  <ul className="list-disc space-y-0.5 pl-4">{errors.map((e) => <li key={e}>{e}</li>)}</ul>
                </Notice>
              </div>
            ) : null}

            <Section title={t("基本信息")}>
              <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_auto]">
                <Field label={t("名称")}>
                  <input ref={nameRef} className={INPUT} value={draft.name} maxLength={60} onChange={(e) => set("name", e.target.value)} placeholder={t("例如：竞品动态、MCP 生态、舆情预警")} />
                </Field>
                <Field label={t("启用")}>
                  <div className="flex h-8 items-center"><Toggle label={t("启用")} checked={draft.enabled} onChange={(v) => set("enabled", v)} /></div>
                </Field>
              </div>
              <Field label={t("说明（可选）")} className="mt-3">
                <input className={INPUT} value={draft.description} maxLength={300} onChange={(e) => set("description", e.target.value)} placeholder={t("写给自己看的备注")} />
              </Field>
            </Section>

            <Section
              title={t("匹配规则")}
              description={t("关键词不区分大小写、简繁体与全半角；英文词按整词匹配，结尾加 * 表示前缀。")}
              actions={
                <Segmented
                  label={t("编辑模式")}
                  value={draft.mode}
                  onChange={switchMode}
                  options={[{ value: "simple", label: t("简单") }, { value: "advanced", label: t("高级") }]}
                />
              }
            >
              {draft.mode === "advanced" && !ruleToSimple(draft.advanced) ? (
                <p className="mb-2 text-[11px] text-ink-500">{t("当前规则含嵌套分组或特殊条件，只能用高级模式编辑。")}</p>
              ) : null}
              {draft.mode === "simple" ? (
                <div className="space-y-3">
                  <Field label={t("包含任一关键词")} hint={t("命中其中一个就算，适合列出同义词、品牌名、产品型号")}>
                    <TagInput label={t("包含任一关键词")} values={draft.simple.anyKeywords} onChange={(v) => set("simple", { ...draft.simple, anyKeywords: v })} placeholder={t("输入后回车，可一次粘贴多个（逗号分隔）")} />
                  </Field>
                  <Field label={t("同时必须包含")} hint={t("这些词必须全部出现，用来收窄范围，例如「华为」+「发布」")}>
                    <TagInput label={t("同时必须包含")} values={draft.simple.allKeywords} onChange={(v) => set("simple", { ...draft.simple, allKeywords: v })} placeholder={t("可留空")} />
                  </Field>
                  <Field label={t("排除词")} hint={t("出现任意一个就不要，在标题、摘要和正文里查找")}>
                    <TagInput label={t("排除词")} tone="bad" values={draft.simple.excludeKeywords} onChange={(v) => set("simple", { ...draft.simple, excludeKeywords: v })} placeholder={t("例如：招聘、广告、推广")} />
                  </Field>
                  <div className="flex flex-wrap items-end gap-4">
                    <Field label={t("匹配范围")}>
                      <Segmented label={t("匹配范围")} value={draft.simple.field} onChange={(field) => set("simple", { ...draft.simple, field })} options={[{ value: "text", label: t("标题+正文") }, { value: "title", label: t("只看标题") }]} />
                    </Field>
                    <Field label={t("发布时效")}>
                      <select className={SELECT} value={draft.simple.maxAgeHours ?? ""} onChange={(e) => set("simple", { ...draft.simple, maxAgeHours: e.target.value ? Number(e.target.value) : null })}>
                        {AGE_OPTIONS.map((o) => <option key={o.label} value={o.value ?? ""}>{t(o.label)}</option>)}
                      </select>
                    </Field>
                    <Field label={t("语言")}>
                      <Segmented label={t("语言")} value={draft.simple.lang} onChange={(lang) => set("simple", { ...draft.simple, lang })} options={[{ value: "all", label: t("不限") }, { value: "zh", label: t("中文") }, { value: "en", label: t("非中文") }]} />
                    </Field>
                    <Field label={t("最低综合分")}>
                      <input type="number" min={0} max={100} className={`${INPUT} w-20`} value={draft.simple.minScore ?? ""} onChange={(e) => set("simple", { ...draft.simple, minScore: e.target.value === "" ? null : Number(e.target.value) })} placeholder={t("不限")} />
                    </Field>
                  </div>
                </div>
              ) : (
                <div className="space-y-2">
                  <RuleBuilder value={draft.advanced} onChange={(advanced) => set("advanced", advanced)} meta={meta} />
                  <Button size="sm" variant="ghost" onClick={() => { setShowJson((v) => !v); setJsonText(JSON.stringify(draft.advanced, null, 2)); setJsonError(""); }}>
                    <Braces size={13} /> {showJson ? t("收起 JSON") : t("以 JSON 编辑")}
                  </Button>
                  {showJson ? (
                    <div>
                      <textarea
                        aria-label={t("规则 JSON")}
                        className={`${TEXTAREA} h-56 font-mono text-[12px]`}
                        value={jsonText}
                        spellCheck={false}
                        onChange={(e) => setJsonText(e.target.value)}
                        onBlur={() => {
                          try {
                            const parsed = JSON.parse(jsonText) as RuleNode;
                            set("advanced", asGroup(parsed));
                            setJsonError("");
                          } catch {
                            setJsonError(t("JSON 格式不正确"));
                          }
                        }}
                      />
                      {jsonError ? <p className="mt-1 text-[11px] text-alert">{jsonError}</p> : <p className="mt-1 text-[11px] text-ink-500">{t("失焦后生效；可直接粘贴别人分享的规则。")}</p>}
                    </div>
                  ) : null}
                </div>
              )}
              {ruleErrors.length && (draft.simple.anyKeywords.length || draft.simple.allKeywords.length || draft.mode === "advanced") ? (
                <div className="mt-3"><Notice tone="bad">{ruleErrors[0]}</Notice></div>
              ) : null}
            </Section>

            <Section title={t("信息源")} description={t("已接入的信息源一有新内容就实时匹配；这里决定看哪些源。")}>
              <div className="space-y-2">
                <Segmented
                  label={t("来源范围")}
                  value={draft.sources.mode}
                  onChange={(mode) => set("sources", { mode, ids: mode === "all" ? [] : draft.sources.ids })}
                  options={[{ value: "all", label: t("全部来源") }, { value: "include", label: t("只看这些") }, { value: "exclude", label: t("排除这些") }]}
                />
                {draft.sources.mode !== "all" ? (
                  <div className="flex flex-wrap gap-1.5 rounded-md border border-ink-200 p-2">
                    {meta.sources.filter((s) => !s.search).map((s) => {
                      const on = draft.sources.ids.includes(s.id);
                      return (
                        <button
                          key={s.id}
                          type="button"
                          aria-pressed={on}
                          onClick={() => set("sources", { ...draft.sources, ids: on ? draft.sources.ids.filter((x) => x !== s.id) : [...draft.sources.ids, s.id] })}
                          className={`rounded border px-2 py-0.5 text-[12px] transition-colors ${on ? "border-brand-border bg-brand-subtle text-accent" : "border-ink-200 text-ink-600 hover:bg-surface-hover"} ${s.enabled ? "" : "opacity-60"}`}
                          title={s.id}
                        >
                          {s.name}
                        </button>
                      );
                    })}
                  </div>
                ) : (
                  <p className="text-[12px] text-ink-500">{t("当前共 {n} 个启用中的信息源", { n: meta.sources.filter((s) => s.enabled && !s.search).length })}</p>
                )}
              </div>
            </Section>

            <Section title={t("主动搜索")} description={t("定时拿搜索词去下列站点搜索，结果只属于这个监控任务。首次运行只建立基线，不会推送。")}>
              <div className="space-y-3">
                {(["news", "community", "code", "video", "external"] as const).map((group) => {
                  const list = meta.providers.filter((p) => p.group === group);
                  if (!list.length) return null;
                  return (
                    <div key={group}>
                      <p className="mb-1 text-[11px] font-medium text-ink-500">{t(GROUP_LABEL[group]!)}</p>
                      <div className="grid gap-1.5 sm:grid-cols-2">
                        {list.map((p) => {
                          const on = draft.search.providers.includes(p.id);
                          return (
                            <label key={p.id} className={`flex cursor-pointer items-start gap-2 rounded-md border px-2.5 py-2 transition-colors ${on ? "border-brand-border bg-brand-subtle/60" : "border-ink-200 hover:bg-surface-hover"}`}>
                              <input
                                type="checkbox"
                                checked={on}
                                onChange={() => set("search", { ...draft.search, providers: on ? draft.search.providers.filter((x) => x !== p.id) : [...draft.search.providers, p.id] })}
                                className="mt-0.5 size-3.5 accent-[var(--color-accent)]"
                              />
                              <span className="min-w-0">
                                <span className="flex items-center gap-1.5 text-[12px] font-medium text-ink-950">
                                  {t(p.label)}
                                  {!p.available ? <Badge tone="warn" title={p.reason ? t(p.reason) : ""}>{t("不可用")}</Badge> : null}
                                </span>
                                <span className="block text-[11px] leading-snug text-ink-500">{t(p.description)}</span>
                              </span>
                            </label>
                          );
                        })}
                      </div>
                    </div>
                  );
                })}
                <Field
                  label={t("搜索词")}
                  hint={
                    <span className="inline-flex flex-wrap items-center gap-1.5">
                      {t("每个搜索词会在每个选中的站点各搜一次")}
                      {validation.ok ? (
                        <button type="button" className="inline-flex items-center gap-0.5 text-accent hover:underline" onClick={() => set("search", { ...draft.search, queries: suggestQueries(rule, 5) })}>
                          <Wand2 size={11} /> {t("按规则生成")}
                        </button>
                      ) : null}
                    </span>
                  }
                >
                  <TagInput label={t("搜索词")} values={draft.search.queries} max={10} onChange={(queries) => set("search", { ...draft.search, queries })} placeholder={t("例如：华为 发布会")} />
                </Field>
                <div className="flex flex-wrap items-end gap-4">
                  <Field label={t("搜索频率")}>
                    <select className={SELECT} value={draft.search.intervalSec} onChange={(e) => set("search", { ...draft.search, intervalSec: Number(e.target.value) })}>
                      {(intervalOptions.includes(draft.search.intervalSec) ? intervalOptions : [...intervalOptions, draft.search.intervalSec].sort((a, b) => a - b)).map((s) => (
                        <option key={s} value={s}>{t("每 {interval}", { interval: formatInterval(s) })}</option>
                      ))}
                    </select>
                  </Field>
                  {taskCount ? (
                    <p className={`pb-1.5 text-[12px] ${taskCount > meta.quota.maxTasks ? "text-alert" : "text-ink-500"}`}>
                      {t("将创建 {n} 个搜索任务（上限 {max}），每天约 {req} 次请求", { n: taskCount, max: meta.quota.maxTasks, req: Math.round(requestsPerDay) })}
                    </p>
                  ) : null}
                </div>
              </div>
            </Section>

            <Section title={t("AI 相关性判定")} description={t("关键词粗筛之后，再让 AI 按你的描述判断是否真的相关；不相关的折叠起来、不通知。")}
              actions={<Toggle label={t("启用 AI 判定")} checked={draft.ai.enabled} disabled={!meta.quota.aiAllowed} onChange={(enabled) => set("ai", { ...draft.ai, enabled })} />}
            >
              {!meta.quota.aiAllowed ? <Notice tone="info">{t("站点未开放个人监控的 AI 判定。")}</Notice> : !meta.aiReady ? <Notice tone="warn">{t("站点还没有配置 AI 引擎（管理区 → AI 引擎），开启后会按「失败时」的策略处理。")}</Notice> : null}
              {draft.ai.enabled ? (
                <div className="mt-2 space-y-3">
                  <Field label={t("想要什么、不要什么")} hint={t("写得越具体越准，例如「只要官方发布的新品和价格调整，不要评测和二手转卖」")}>
                    <textarea className={`${TEXTAREA} h-20`} maxLength={600} value={draft.ai.intent} onChange={(e) => set("ai", { ...draft.ai, intent: e.target.value })} />
                  </Field>
                  <div className="flex flex-wrap items-end gap-4">
                    <Field label={t("相关度阈值：{n}", { n: draft.ai.minScore })}>
                      <input type="range" min={0} max={100} step={5} value={draft.ai.minScore} onChange={(e) => set("ai", { ...draft.ai, minScore: Number(e.target.value) })} className="w-48 accent-[var(--color-accent)]" />
                    </Field>
                    <Field label={t("AI 失败或超额时")}>
                      <Segmented label={t("AI 失败或超额时")} value={draft.ai.onFailure} onChange={(onFailure) => set("ai", { ...draft.ai, onFailure })} options={[{ value: "keep", label: t("照常通知") }, { value: "drop", label: t("不通知") }]} />
                    </Field>
                    <Field label={t("每天最多判定")}>
                      <input type="number" min={1} max={5000} className={`${INPUT} w-24`} value={draft.ai.maxPerDay} onChange={(e) => set("ai", { ...draft.ai, maxPerDay: Number(e.target.value) || 1 })} />
                    </Field>
                  </div>
                </div>
              ) : null}
            </Section>

            <Section title={t("通知")} description={t("命中记录始终保存在时间线里；这里决定是否以及如何推送。")}>
              <div className="space-y-3">
                <Segmented
                  label={t("通知方式")}
                  value={draft.notify.mode}
                  onChange={(mode) => set("notify", { ...draft.notify, mode })}
                  options={[{ value: "off", label: t("不推送") }, { value: "instant", label: t("即时") }, { value: "batch", label: t("攒批") }, { value: "daily", label: t("每日汇总") }]}
                />
                {draft.notify.mode !== "off" ? (
                  <>
                    {personal ? (
                      <Notice tone="info">{t("推送到你在「账号与通知」里配置的 Telegram Bot 或 Webhook。")}</Notice>
                    ) : (
                      <div className="flex flex-wrap items-end gap-3">
                        <Field label={t("渠道")}>
                          <select className={SELECT} value={draft.notify.channel} onChange={(e) => set("notify", { ...draft.notify, channel: e.target.value as MonitorNotify["channel"] })}>
                            <option value="default">{t("站点 Telegram（默认会话）")}</option>
                            <option value="telegram">{t("站点 Telegram（指定会话）")}</option>
                            <option value="webhook">Webhook</option>
                          </select>
                        </Field>
                        {draft.notify.channel === "telegram" ? (
                          <Field label="Chat ID">
                            <input className={`${INPUT} w-48`} value={draft.notify.telegramChatId} onChange={(e) => set("notify", { ...draft.notify, telegramChatId: e.target.value })} placeholder="-1001234567890" />
                          </Field>
                        ) : null}
                        {draft.notify.channel === "webhook" ? (
                          <>
                            <Field label={t("Webhook 地址")} className="min-w-72 flex-1">
                              <input className={INPUT} value={draft.notify.webhookUrl} onChange={(e) => set("notify", { ...draft.notify, webhookUrl: e.target.value })} placeholder="https://example.com/hooks/radar" />
                            </Field>
                            <Field
                              label={t("签名密钥（可选）")}
                              hint={draft.notify.clearWebhookSecret ? t("保存后清除") : draft.notify.hasWebhookSecret ? (
                                <span>
                                  {t("已设置；留空则保持不变")}{" "}
                                  <button type="button" className="text-accent hover:underline" onClick={() => set("notify", { ...draft.notify, webhookSecret: "", clearWebhookSecret: true })}>{t("清除密钥")}</button>
                                </span>
                              ) : t("随请求头 X-Radar-Secret 发送")}
                            >
                              <input className={`${INPUT} w-48`} type="password" value={draft.notify.webhookSecret} onChange={(e) => set("notify", { ...draft.notify, webhookSecret: e.target.value, clearWebhookSecret: undefined })} autoComplete="new-password" />
                            </Field>
                          </>
                        ) : null}
                        {!meta.telegramReady && draft.notify.channel !== "webhook" ? <Notice tone="warn">{t("站点未在 .env 配置 TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID，Telegram 通知不会送达。")}</Notice> : null}
                      </div>
                    )}
                    <div className="flex flex-wrap items-end gap-4">
                      {draft.notify.mode === "batch" ? (
                        <Field label={t("攒批间隔（分钟）")}>
                          <input type="number" min={5} max={1440} className={`${INPUT} w-24`} value={draft.notify.batchMinutes} onChange={(e) => set("notify", { ...draft.notify, batchMinutes: Number(e.target.value) || 30 })} />
                        </Field>
                      ) : null}
                      {draft.notify.mode === "daily" ? (
                        <Field label={t("每天发送时间")}>
                          <input type="time" className={`${INPUT} w-28`} value={draft.notify.dailyAt} onChange={(e) => set("notify", { ...draft.notify, dailyAt: e.target.value || "09:00" })} />
                        </Field>
                      ) : null}
                      <Field label={t("免打扰")}>
                        <div className="flex h-8 items-center gap-1.5">
                          <input type="checkbox" aria-label={t("启用免打扰")} checked={Boolean(draft.notify.quietHours)} onChange={(e) => set("notify", { ...draft.notify, quietHours: e.target.checked ? "23:00-08:00" : "" })} className="size-3.5 accent-[var(--color-accent)]" />
                          {draft.notify.quietHours ? (
                            <>
                              <input type="time" aria-label={t("免打扰开始")} className={`${INPUT} w-24`} value={quiet[0] ?? ""} onChange={(e) => set("notify", { ...draft.notify, quietHours: `${e.target.value}-${quiet[1] ?? "08:00"}` })} />
                              <span className="text-ink-400">–</span>
                              <input type="time" aria-label={t("免打扰结束")} className={`${INPUT} w-24`} value={quiet[1] ?? ""} onChange={(e) => set("notify", { ...draft.notify, quietHours: `${quiet[0] ?? "23:00"}-${e.target.value}` })} />
                            </>
                          ) : <span className="text-[12px] text-ink-500">{t("关闭")}</span>}
                        </div>
                      </Field>
                      <Field label={t("每小时最多")}>
                        <input type="number" min={1} max={200} className={`${INPUT} w-20`} value={draft.notify.maxPerHour} onChange={(e) => set("notify", { ...draft.notify, maxPerHour: Number(e.target.value) || 1 })} />
                      </Field>
                      <Field label={t("时区")}>
                        <input className={`${INPUT} w-40`} value={draft.notify.timezone} onChange={(e) => set("notify", { ...draft.notify, timezone: e.target.value })} />
                      </Field>
                    </div>
                    {editing ? (
                      <div className="flex items-center gap-2">
                        <Button size="sm" onClick={() => void testNotify()} disabled={testState.busy}>
                          {testState.busy ? <Loader2 size={13} className="animate-spin" /> : <Send size={13} />} {t("发送测试消息")}
                        </Button>
                        {testState.message ? <span className={`text-[12px] ${testState.ok ? "text-deal" : "text-alert"}`}>{testState.message}</span> : null}
                      </div>
                    ) : null}
                  </>
                ) : null}
              </div>
            </Section>

            <Section title={t("保存选项")}>
              <Field label={t("保存后回填历史命中")} hint={t("按规则扫描最近的内容，静默写入时间线（不推送、不送 AI）")}>
                <select className={`${SELECT} w-48`} value={draft.backfillDays} onChange={(e) => set("backfillDays", Number(e.target.value))}>
                  <option value={0}>{t("不回填")}</option>
                  <option value={1}>{t("最近 1 天")}</option>
                  <option value={7}>{t("最近 7 天")}</option>
                  <option value={30}>{t("最近 30 天")}</option>
                </select>
              </Field>
            </Section>
          </div>

          <aside className="hidden min-h-0 overflow-y-auto border-l border-ink-200 bg-canvas lg:block">
            <PreviewPanel preview={preview} days={days} setDays={setDays} ruleErrors={ruleErrors} />
          </aside>
        </div>

        <footer className="flex items-center justify-between gap-3 border-t border-ink-200 px-5 py-3">
          <span className="text-[12px] text-ink-500">
            {preview.data ? t("近 {days} 天会命中 {n} 条", { days: preview.data.days, n: preview.data.matched }) : ruleErrors.length ? ruleErrors[0] : ""}
          </span>
          <div className="flex items-center gap-2">
            <Button onClick={onClose}>{t("取消")}</Button>
            <Button variant="primary" onClick={() => void save()} disabled={saving}>
              {saving ? <Loader2 size={13} className="animate-spin" /> : <Sparkles size={13} />}
              {editing ? t("保存修改") : t("创建监控")}
            </Button>
          </div>
        </footer>
      </div>
    </div>
  );
}

function PreviewPanel({ preview, days, setDays, ruleErrors }: {
  preview: { data: PreviewResult | null; loading: boolean; error: string | null };
  days: number;
  setDays: (d: number) => void;
  ruleErrors: string[];
}) {
  const data = preview.data;
  const maxDay = Math.max(1, ...(data?.byDay.map((d) => d.count) ?? [1]));
  return (
    <div className="p-4">
      <div className="mb-3 flex items-center justify-between gap-2">
        <h3 className="text-[13px] font-semibold text-ink-950">{t("命中预览")}</h3>
        <Segmented label={t("预览范围")} value={String(days)} onChange={(v) => setDays(Number(v))} options={[{ value: "1", label: t("1 天") }, { value: "7", label: t("7 天") }, { value: "30", label: t("30 天") }]} />
      </div>
      {ruleErrors.length && !data ? (
        <p className="text-[12px] leading-relaxed text-ink-500">{t("填好关键词后，这里会用历史数据实时演示规则会命中哪些内容。")}</p>
      ) : preview.error ? (
        <Notice tone="bad">{preview.error}</Notice>
      ) : !data ? (
        <p className="flex items-center gap-1.5 text-[12px] text-ink-500"><Loader2 size={13} className="animate-spin" /> {t("正在计算…")}</p>
      ) : (
        <div className={preview.loading ? "opacity-60 transition-opacity" : "transition-opacity"}>
          <p className="text-[22px] font-semibold tabular-nums text-ink-950">
            {data.matched}
            <span className="ml-1.5 text-[12px] font-normal text-ink-500">{t("条命中 · 近 {days} 天", { days: data.days })}</span>
          </p>
          <p className="mt-0.5 text-[11px] text-ink-500">
            {t("扫描 {n} 条 · {ms} ms · {mode}", { n: data.scanned, ms: data.elapsedMs, mode: data.usesIndex ? t("全文索引") : t("顺序扫描") })}
          </p>
          {data.truncated ? <p className="mt-1 text-[11px] text-code">{t("内容太多，只扫描了最新的一部分，实际命中可能更多")}</p> : null}
          {data.byDay.length ? (
            <div className="mt-3 flex h-12 items-end gap-0.5" aria-label={t("按天分布")}>
              {data.byDay.map((d) => (
                <div key={d.day} title={`${d.day}: ${d.count}`} className="min-w-1 flex-1 rounded-sm bg-accent/70" style={{ height: `${Math.max(6, (d.count / maxDay) * 100)}%` }} />
              ))}
            </div>
          ) : null}
          {data.bySource.length ? (
            <ul className="mt-3 space-y-1">
              {data.bySource.slice(0, 5).map((s) => (
                <li key={s.sourceId} className="flex items-center justify-between gap-2 text-[12px]">
                  <span className="truncate text-ink-700">{s.sourceName}</span>
                  <span className="font-mono tabular-nums text-ink-500">{s.count}</span>
                </li>
              ))}
            </ul>
          ) : null}
          <div className="mt-4 space-y-2.5">
            {data.samples.length === 0 ? <p className="text-[12px] text-ink-500">{t("这段时间没有内容命中。可以放宽关键词，或者在「主动搜索」里让雷达主动去找。")}</p> : null}
            {data.samples.map((s) => (
              <article key={s.item.id} className="rounded-md border border-ink-200 bg-surface p-2.5">
                <a href={s.item.url} target="_blank" rel="noreferrer noopener" className="text-[12px] font-medium leading-snug text-ink-950 hover:text-accent">
                  <Highlight text={s.item.title} ranges={s.item.titleRanges} />
                </a>
                {s.item.snippet ? <p className="mt-1 line-clamp-2 text-[11px] leading-relaxed text-ink-500"><Highlight text={s.item.snippet} ranges={s.item.snippetRanges} /></p> : null}
                <p className="mt-1 text-[11px] text-ink-400">{s.item.sourceName} · {relativeTime(s.item.publishedAt ?? s.item.seenAt)}</p>
              </article>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
