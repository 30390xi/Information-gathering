import { useEffect, useMemo, useState } from "react";
import { Eye, Plus, Trash2, TriangleAlert } from "lucide-react";
import type { AiPromptPreview, ProjectInput, ProjectView, ReanalyzeEstimate, SourceView } from "../../../shared/types.ts";
import { AI_PROMPT_MAX, AI_ROLE_MAX, DEFAULT_AI_ROLE, PLATFORM_LABEL, cleanAiPrompt, cleanAiRole, sourceKindText } from "../../../shared/types.ts";
import { api } from "../lib/api.ts";
import { useApi, useDebounced } from "../lib/hooks.ts";
import { fmtTime } from "../lib/format.ts";
import { navigate } from "../lib/router.ts";
import { Button, Dialog, ErrorNote, Field, OriginLink, Panel, Spinner, TagInput, Toggle, cx, useToast } from "../ui.tsx";
import { useProjects } from "../App.tsx";
import { ProjectHeader } from "./ProjectPage.tsx";
import { BlocklistEditor } from "../components/Blocklist.tsx";

type Preview = { scanned: number; matched: number; blocked: number; samples: { title: string; url: string; siteName: string | null; platform: string; publishedAt: string | null; terms: string[] }[] };

const EMPTY: ProjectInput = {
  name: "",
  description: "",
  keywords: [],
  mustWords: [],
  excludeWords: [],
  searchQueries: [],
  sourceIds: [],
  excludedSourceIds: [],
  blockedAuthors: [],
  blockedDomains: [],
  reviewPages: [],
  intervalHours: 5,
  aiEnabled: true,
  aiRole: "",
  aiPrompt: "",
  enabled: true,
};

const INTERVALS = [1, 2, 3, 4, 5, 6, 8, 12, 24];

function queriesFrom(keywords: string[]): string[] {
  return [...new Set(keywords.map((k) => k.split(/\s*[+＋]\s*/).filter(Boolean).join(" ")).filter(Boolean))].slice(0, 12);
}

/** 词表输入：词少时用标签；词多（关键词库生成的上百条）或有规则串时按行编辑，一行一条 */
function WordListInput({ label, value, onChange, placeholder }: { label: string; value: string[]; onChange: (v: string[]) => void; placeholder?: string }) {
  const big = value.length > 40 || value.some((v) => v.length > 40);
  const [lines, setLines] = useState(big);
  const [text, setText] = useState(() => value.join("\n"));
  useEffect(() => {
    if (!lines) setText(value.join("\n"));
  }, [value, lines]);
  return (
    <div>
      {lines ? (
        <textarea
          aria-label={label}
          className="field font-mono text-[12px]"
          rows={Math.min(Math.max(value.length + 1, 4), 14)}
          value={text}
          placeholder={placeholder}
          onChange={(e) => setText(e.target.value)}
          onBlur={() => onChange([...new Set(text.split(/\n/).map((l) => l.trim()).filter(Boolean))])}
        />
      ) : (
        <TagInput label={label} value={value} onChange={onChange} placeholder={placeholder} max={3000} />
      )}
      <div className="mt-1 flex items-center gap-3 text-[12px] text-ink-3">
        <span className="tnum">{value.length} 条</span>
        <button
          type="button"
          className="underline-offset-2 hover:underline"
          onClick={() => {
            setText(value.join("\n"));
            setLines((v) => !v);
          }}
        >
          {lines ? "改用标签" : "按行编辑（一行一条）"}
        </button>
      </div>
    </div>
  );
}

export function ProjectEditor({ id }: { id: number | null }) {
  const toast = useToast();
  const { reload: reloadProjects } = useProjects();
  const existing = useApi<ProjectView>(id ? `/api/projects/${id}` : null);
  const sources = useApi<SourceView[]>("/api/sources");
  const [form, setForm] = useState<ProjectInput | null>(id ? null : EMPTY);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  /** 研判口径改了以后，保存时重新研判最近几天（0 = 不重判） */
  const [rejudgeDays, setRejudgeDays] = useState(0);

  useEffect(() => {
    if (id && existing.data && !form) {
      const p = existing.data;
      setForm({
        name: p.name,
        description: p.description,
        keywords: p.keywords,
        mustWords: p.mustWords,
        excludeWords: p.excludeWords,
        searchQueries: p.searchQueries,
        sourceIds: p.sourceIds,
        excludedSourceIds: p.excludedSourceIds,
        blockedAuthors: p.blockedAuthors,
        blockedDomains: p.blockedDomains,
        reviewPages: p.reviewPages,
        intervalHours: p.intervalHours,
        aiEnabled: p.aiEnabled,
        aiRole: p.aiRole,
        aiPrompt: p.aiPrompt,
        enabled: p.enabled,
      });
    }
  }, [id, existing.data, form]);

  const ruleKey = useDebounced(form ? JSON.stringify([form.keywords, form.mustWords, form.excludeWords, form.blockedAuthors, form.blockedDomains]) : "", 700);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  useEffect(() => {
    if (!ruleKey) return;
    const [keywords, mustWords, excludeWords, blockedAuthors, blockedDomains] = JSON.parse(ruleKey) as string[][];
    if (!keywords?.length) {
      setPreview(null);
      return;
    }
    api.post<Preview>("/api/rules/preview", { keywords, mustWords, excludeWords, blockedAuthors, blockedDomains, days: 30 }).then(
      (r) => {
        setPreview(r);
        setPreviewError(null);
      },
      (err: unknown) => setPreviewError(err instanceof Error ? err.message : String(err)),
    );
  }, [ruleKey]);

  const set = <K extends keyof ProjectInput>(key: K, value: ProjectInput[K]) => setForm((f) => (f ? { ...f, [key]: value } : f));
  // 和服务端保存时的整理方式一致，只多打了空格、空行不算改动
  const aiChanged = Boolean(
    id && form && existing.data && (cleanAiRole(form.aiRole) !== existing.data.aiRole || cleanAiPrompt(form.aiPrompt) !== existing.data.aiPrompt),
  );

  const publicSources = useMemo(() => (sources.data ?? []).filter((s) => s.scope === "public"), [sources.data]);
  const projectSources = useMemo(() => (sources.data ?? []).filter((s) => s.scope === "project"), [sources.data]);

  if (id && !existing.data) return existing.error ? <ErrorNote message={existing.error} /> : <Spinner />;
  if (!form) return <Spinner />;

  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      // 点评页面边输边存的是原样的几行，保存时去掉空行
      const body = { ...form, reviewPages: form.reviewPages.map((u) => u.trim()).filter(Boolean) };
      const saved = id ? await api.put<ProjectView & { rematched?: number }>(`/api/projects/${id}`, body) : await api.post<ProjectView>("/api/projects", body);
      let requeued = 0;
      if (id && aiChanged && form.aiEnabled && rejudgeDays > 0) {
        try {
          requeued = (await api.post<{ queued: number }>(`/api/projects/${id}/reanalyze`, { days: rejudgeDays })).queued;
        } catch (err) {
          toast(`已保存，但重新研判没有排上：${err instanceof Error ? err.message : String(err)}`, "error");
        }
      }
      void reloadProjects();
      const notes = [
        saved && "rematched" in saved && saved.rematched ? `按新规则补录了 ${saved.rematched} 条` : "",
        requeued ? `${requeued} 条按新口径重新排队研判` : "",
      ].filter(Boolean);
      toast(id ? ["已保存", ...notes].join("，") : "项目已创建，正在采集第一轮");
      navigate(`/p/${saved.id}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const remove = async () => {
    if (!id) return;
    await api.del(`/api/projects/${id}`);
    void reloadProjects();
    toast("项目已删除");
    navigate("/");
  };

  const effectiveQueries = form.searchQueries.length ? form.searchQueries : queriesFrom(form.keywords);
  // 填了携程景点页，但「携程点评」这个源用不了时提醒一句
  const ctrip = sources.data?.find((s) => s.id === "ctrip");
  const ctripNote = !ctrip || !form.reviewPages.some((u) => u.trim())
    ? null
    : !ctrip.enabled
      ? "信息源「携程点评」已停用，填了也不会采集，请先在「信息源」里启用。"
      : form.excludedSourceIds.includes("ctrip")
        ? "上面「信息源」里关掉了「携程点评」，填了也不会采集。"
        : !ctrip.available
          ? `携程点评由本机采集器采集：${ctrip.unavailableReason ?? "暂时用不了"}。`
          : null;

  return (
    <div className="max-w-[1360px]">
      {id && existing.data ? (
        <ProjectHeader project={existing.data} tab="edit" onChanged={() => void existing.reload()} />
      ) : (
        <header className="mb-5">
          <h1 className="text-[26px] font-bold">新建项目</h1>
          <p className="mt-1.5 text-ink-2">每个景区（或文旅项目）建一个项目。保存后立即采集一轮，之后按设定的周期自动采集。</p>
        </header>
      )}

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1fr)_360px]">
        <div className="space-y-5">
          <Panel title="基本信息">
            <div className="space-y-4">
              <Field label="项目名称">
                <input className="field" value={form.name} onChange={(e) => set("name", e.target.value)} placeholder="例如：九寨沟" maxLength={40} />
              </Field>
              <Field label="项目说明" hint="景区全称、所在地、关注重点。AI 判断「是不是在说这个景区」和情感时会参考。">
                <textarea className="field" rows={2} value={form.description} onChange={(e) => set("description", e.target.value)} placeholder="例如：九寨沟风景名胜区，位于四川省阿坝州九寨沟县，国家 5A 级景区" maxLength={500} />
              </Field>
            </div>
          </Panel>

          <Panel title="关键词">
            <div className="space-y-4">
              <Field
                group
                label="主体词"
                hint={
                  <>
                    命中任意一个就收录。全称、简称、英文名都可以加；用 + 连接表示几个词要同时出现，例如「九寨沟+门票」。也可以写规则串：<code>西藏 && (景区 || 景点)</code>（&& 并且、|| 或者、-() 不含）。用「西藏专项 → 关键词库」可以一键生成。
                  </>
                }
              >
                <WordListInput label="主体词" value={form.keywords} onChange={(v) => set("keywords", v)} placeholder="输入后按回车，例如：九寨沟、九寨沟景区、Jiuzhaigou" />
              </Field>
              <Field group label="限定词（可选）" hint="地名有重名时用：设置后，内容还必须包含其中一个词。例如主体词「黄龙」，限定词「松潘」「景区」「阿坝」，就不会收进杭州黄龙体育中心的新闻。">
                <WordListInput label="限定词" value={form.mustWords} onChange={(v) => set("mustWords", v)} placeholder="不需要可以留空" />
              </Field>
              <Field group label="排除词" hint="内容里出现这些词就不收录，例如招聘、二手、同名的其它地方。也支持 + 连接。">
                <WordListInput label="排除词" value={form.excludeWords} onChange={(v) => set("excludeWords", v)} placeholder="例如：招聘、二手、聊城版+九寨沟" />
              </Field>
              <Field
                group
                label="搜索词（可选）"
                hint={
                  <>
                    去各个平台搜索时用的词，最多 12 个。留空时直接用主体词：
                    {effectiveQueries.length ? effectiveQueries.map((q) => `「${q}」`).join("") : "（先填主体词）"}。想专门盯负面可以加「九寨沟 投诉」「九寨沟 排队」这类组合。
                  </>
                }
              >
                <TagInput label="搜索词" value={form.searchQueries} onChange={(v) => set("searchQueries", v)} placeholder="留空则用主体词" max={60} />
              </Field>
            </div>
          </Panel>

          <Panel title="黑名单">
            <p className="mb-4 text-[13px] leading-relaxed text-ink-2">
              反复出现的营销号、旅行社广告号、垃圾站，用排除词很难拦干净时加在这里。只对本项目生效：内容照常入库，只是不收进这个项目，也不会送 AI 研判。
              所有项目都不想要的，加到「系统设置 → 采集与保留」的全局黑名单。
            </p>
            <BlocklistEditor
              value={{ authors: form.blockedAuthors, domains: form.blockedDomains }}
              onChange={(v) => setForm((f) => (f ? { ...f, blockedAuthors: v.authors, blockedDomains: v.domains } : f))}
              scope={id}
            />
          </Panel>

          <Panel title="信息源">
            {!sources.data ? (
              <Spinner />
            ) : (
              <div className="space-y-5">
                <fieldset className="border-0 p-0">
                  <legend className="mb-1 text-[13px] font-medium">公共源</legend>
                  <p className="mb-2 text-[13px] text-ink-3">对所有项目生效，不需要的可以在这里关掉。</p>
                  <SourceChecklist
                    list={publicSources}
                    isOn={(s) => !form.excludedSourceIds.includes(s.id)}
                    toggle={(s, on) => set("excludedSourceIds", on ? form.excludedSourceIds.filter((x) => x !== s.id) : [...form.excludedSourceIds, s.id])}
                  />
                </fieldset>
                <fieldset className="border-0 p-0">
                  <legend className="mb-1 text-[13px] font-medium">专属源</legend>
                  <p className="mb-2 text-[13px] text-ink-3">只对勾选它的项目生效，比如四川的景区勾选「四川主流媒体」。</p>
                  {projectSources.length ? (
                    <SourceChecklist list={projectSources} isOn={(s) => form.sourceIds.includes(s.id)} toggle={(s, on) => set("sourceIds", on ? [...form.sourceIds, s.id] : form.sourceIds.filter((x) => x !== s.id))} />
                  ) : (
                    <p className="text-[13px] text-ink-2">还没有专属源。</p>
                  )}
                  <a href="#/sources/new" className="mt-2 inline-flex items-center gap-1 text-[13px] text-ink-2 underline-offset-2 hover:text-ink hover:underline">
                    <Plus className="size-3.5" aria-hidden />
                    添加专属源（例如某个省的媒体官网）
                  </a>
                </fieldset>
              </div>
            )}
          </Panel>

          <Panel title="点评页面">
            <p className="mb-4 text-[13px] leading-relaxed text-ink-2">
              景区在携程上的景点页。本机采集器每轮打开这些页面，按最新读取游客点评（默认只要 3 分及以下的中差评，可以在「信息源 → 携程点评」里改），不按关键词，直接收进本项目。
            </p>
            <Field
              label="携程景点页"
              hint={
                <>
                  在电脑浏览器打开携程的景点页，复制地址栏里的链接，每行一个，例如 https://you.ctrip.com/sight/jiuzhaigou25/1452.html。景区有多个景点页（不同入口、分景点）可以都填上，最多 10 个。美团、大众点评、高德之后再支持。
                </>
              }
            >
              <textarea
                className="field font-mono text-[13px]"
                rows={3}
                value={form.reviewPages.join("\n")}
                onChange={(e) => set("reviewPages", e.target.value.split("\n"))}
                placeholder="https://you.ctrip.com/sight/…/….html"
                spellCheck={false}
              />
            </Field>
            {ctripNote && (
              <p className="mt-3 flex items-start gap-1.5 text-[13px] text-mid">
                <TriangleAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden />
                {ctripNote}
              </p>
            )}
          </Panel>

          <Panel title="采集与研判">
            <div className="grid gap-5 sm:grid-cols-2">
              <Field label="采集频率" hint="每隔多久去各个搜索源搜一轮。频率越高越容易被平台限流。">
                <select className="field" value={form.intervalHours} onChange={(e) => set("intervalHours", Number(e.target.value))}>
                  {INTERVALS.map((h) => (
                    <option key={h} value={h}>
                      每 {h} 小时
                    </option>
                  ))}
                </select>
              </Field>
              <div className="space-y-3 pt-6">
                <label className="flex items-center gap-3">
                  <Toggle checked={form.aiEnabled} onChange={(v) => set("aiEnabled", v)} label="AI 研判" />
                  <span>
                    AI 研判<span className="ml-2 text-[13px] text-ink-3">逐条判断相关性和 1–5 分情感</span>
                  </span>
                </label>
                {id && (
                  <label className="flex items-center gap-3">
                    <Toggle checked={form.enabled} onChange={(v) => set("enabled", v)} label="启用项目" />
                    <span>
                      启用<span className="ml-2 text-[13px] text-ink-3">停用后不再自动采集，历史数据保留</span>
                    </span>
                  </label>
                )}
              </div>
            </div>
            <AiJudgeFields form={form} set={set} projectId={id} changed={aiChanged} rejudgeDays={rejudgeDays} setRejudgeDays={setRejudgeDays} />
          </Panel>

          {error && <ErrorNote message={error} />}
          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line pt-4">
            <div className="flex gap-2">
              <Button variant="primary" busy={saving} onClick={() => void save()}>
                {id ? "保存修改" : "创建并开始采集"}
              </Button>
              <Button variant="ghost" onClick={() => navigate(id ? `/p/${id}` : "/")}>
                取消
              </Button>
            </div>
            {id && (
              <Button variant="danger" icon={<Trash2 className="size-4" aria-hidden />} onClick={() => setConfirmDelete(true)}>
                删除项目
              </Button>
            )}
          </div>
        </div>

        <aside className="lg:sticky lg:top-20 lg:self-start">
          <Panel title="规则预览">
            {!form.keywords.length ? (
              <p className="text-[13px] text-ink-2">填好主体词后，这里会显示库里最近 30 天已有内容中，哪些会被收录。</p>
            ) : previewError ? (
              <ErrorNote message={previewError} />
            ) : !preview ? (
              <Spinner label="正在匹配" />
            ) : preview.scanned === 0 ? (
              <p className="text-[13px] leading-relaxed text-ink-2">库里还没有内容可以预览。保存后会立即去各个信息源搜索。</p>
            ) : (
              <div>
                <p className="text-[14px]">
                  最近 30 天的 <span className="num font-semibold">{preview.scanned}</span> 条内容里，有 <span className="num text-[18px] font-semibold">{preview.matched}</span> 条会被收录。
                  {preview.blocked > 0 && (
                    <span className="text-ink-2">
                      另有 <span className="num font-semibold text-ink">{preview.blocked}</span> 条被黑名单拦下。
                    </span>
                  )}
                </p>
                <p className="mt-1 text-[12px] text-ink-3">只用库里已有的内容演示规则效果；保存后还会用搜索词去各平台搜新的。</p>
                <ul className="mt-3 list-none space-y-2 p-0">
                  {preview.samples.slice(0, 8).map((s) => (
                    <li key={`${s.url}|${s.title}`} className="text-[13px]">
                      <OriginLink url={s.url} className="line-clamp-2 text-ink no-underline hover:underline">
                        {s.title}
                      </OriginLink>
                      <span className="text-[12px] text-ink-3">
                        {s.siteName || PLATFORM_LABEL[s.platform as keyof typeof PLATFORM_LABEL] || ""} {fmtTime(s.publishedAt)} 命中「
                        {s.terms.slice(0, 6).map((t) => (t.length > 36 ? `${t.slice(0, 36)}…` : t)).join("」「")}」
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </Panel>
        </aside>
      </div>

      <Dialog
        open={confirmDelete}
        onClose={() => setConfirmDelete(false)}
        title={`删除项目「${existing.data?.name ?? ""}」？`}
        footer={
          <>
            <Button variant="ghost" onClick={() => setConfirmDelete(false)}>
              取消
            </Button>
            <Button variant="danger" onClick={() => void remove()}>
              删除项目和它的舆情
            </Button>
          </>
        }
      >
        <p className="text-ink-2">项目下已采集的舆情、AI 研判和人工校正都会一起删除，不能恢复。只是暂时不想采集的话，可以在「采集与研判」里停用项目。</p>
      </Dialog>
    </div>
  );
}

const PROMPT_PLACEHOLDER = [
  "一行一条，写清楚「什么情况 → 怎么判」，例如：",
  "「阿里」指西藏阿里地区，只讲阿里巴巴、阿里云等企业的内容判为不相关",
  "游客高反、受困的报道，重点是景区救援处置得当的，按偏正面（4 分）",
  "游客讨论门票、索道涨价，即使语气平和也按偏负面（2 分）",
].join("\n");

/** 「采集与研判」里的 AI 研判口径：研判角色、补充提示词、查看完整提示词；改了口径可以顺带重判最近几天 */
function AiJudgeFields({
  form,
  set,
  projectId,
  changed,
  rejudgeDays,
  setRejudgeDays,
}: {
  form: ProjectInput;
  set: <K extends keyof ProjectInput>(key: K, value: ProjectInput[K]) => void;
  projectId: number | null;
  changed: boolean;
  rejudgeDays: number;
  setRejudgeDays: (days: number) => void;
}) {
  const [preview, setPreview] = useState<AiPromptPreview | null>(null);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const showRejudge = Boolean(projectId) && changed && form.aiEnabled;
  const estimate = useApi<ReanalyzeEstimate>(showRejudge ? `/api/projects/${projectId}/reanalyze-estimate` : null);
  const chosen = estimate.data?.windows.find((w) => w.days === rejudgeDays);
  const remaining = estimate.data?.remainingToday;

  const openPreview = async () => {
    setPreviewOpen(true);
    setPreview(null);
    setPreviewError(null);
    try {
      setPreview(
        await api.post<AiPromptPreview>("/api/ai/prompt-preview", {
          projectId,
          name: form.name,
          description: form.description,
          keywords: form.keywords,
          aiRole: form.aiRole,
          aiPrompt: form.aiPrompt,
        }),
      );
    } catch (err) {
      setPreviewError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div className="mt-5 border-t border-line pt-4">
      <h3 className="text-[14px] font-semibold">AI 研判口径（可选）</h3>
      <p className="mt-1 mb-4 text-[13px] leading-relaxed text-ink-2">
        默认按文旅舆情分析员的通用口径判断相关性、打分。关键词有歧义，或者这个项目有自己的判断标准时，在这里告诉 AI。只影响 AI 研判，不影响采集和关键词匹配。
        {!form.aiEnabled && <span className="text-ink-3">（AI 研判已关闭，打开后生效）</span>}
      </p>
      <div className="space-y-4">
        <Field
          label="研判角色"
          hint="留空用默认角色。非文旅项目可以改，例如「你是电竞行业的舆情分析员，熟悉 KPL 职业联赛的选手和战队」。只替换开头这一句，研判要求和输出格式不变。"
        >
          <input className="field" value={form.aiRole} onChange={(e) => set("aiRole", e.target.value)} placeholder={DEFAULT_AI_ROLE} maxLength={AI_ROLE_MAX} />
        </Field>
        <Field
          label="补充提示词"
          hint={
            <>
              与通用研判要求冲突时，AI 以这里为准。项目说明写「这是什么」，这里写「怎么判」。在详情里改分、标为无关也会起作用：最近的人工校正会作为例子一起交给 AI。
              <span className="tnum ml-2">
                {form.aiPrompt.length} / {AI_PROMPT_MAX}
              </span>
            </>
          }
        >
          <textarea className="field text-[13px]" rows={4} value={form.aiPrompt} onChange={(e) => set("aiPrompt", e.target.value)} placeholder={PROMPT_PLACEHOLDER} maxLength={AI_PROMPT_MAX} />
        </Field>
        <Button size="sm" variant="ghost" icon={<Eye className="size-3.5" aria-hidden />} onClick={() => void openPreview()}>
          查看发给 AI 的完整提示词
        </Button>
      </div>

      {showRejudge && (
        <div className="mt-4 rounded-md border border-btn/40 bg-sign-wash/50 px-3 py-2.5 text-[13px]">
          <label className="flex flex-wrap items-center gap-2">
            <span>口径有改动，已研判的内容不会自动改。保存后重新研判：</span>
            <select className="field !w-auto !py-1 text-[13px]" value={rejudgeDays} onChange={(e) => setRejudgeDays(Number(e.target.value))}>
              <option value={0}>不重新研判（只影响之后的内容）</option>
              {(estimate.data?.windows ?? []).map((w) => (
                <option key={w.days} value={w.days} disabled={!w.count}>
                  最近 {w.days === 1 ? "24 小时" : `${w.days} 天`}（{w.count} 条）
                </option>
              ))}
            </select>
          </label>
          <p className="mt-1.5 text-ink-3">
            按发布时间算，人工校正过的结论不受影响。
            {remaining === null
              ? "AI 还没配置好，排上的内容等配置好后再研判。"
              : remaining !== undefined && (chosen && chosen.count > remaining ? `今天还能研判 ${remaining} 条，超出的明天自动继续，新采集的内容优先。` : `今天还能研判 ${remaining} 条。`)}
          </p>
        </div>
      )}

      <Dialog open={previewOpen} onClose={() => setPreviewOpen(false)} title="发给 AI 的系统提示词" width={760}>
        {previewError ? (
          <ErrorNote message={previewError} />
        ) : !preview ? (
          <Spinner />
        ) : (
          <div>
            <p className="mb-3 text-[13px] leading-relaxed text-ink-2">
              按表单里当前（还没保存）的内容生成，每批研判都发这一段{preview.examples > 0 ? `，含最近 ${preview.examples} 条人工校正的例子` : ""}。每条内容的平台、来源、标题、正文片段和热门评论另外发送。
            </p>
            <pre className="rounded-md bg-sunken p-3 font-mono text-[12px] leading-relaxed whitespace-pre-wrap">{preview.system}</pre>
          </div>
        )}
      </Dialog>
    </div>
  );
}

function SourceChecklist({ list, isOn, toggle }: { list: SourceView[]; isOn: (s: SourceView) => boolean; toggle: (s: SourceView, on: boolean) => void }) {
  return (
    <ul className="grid list-none gap-2 p-0 sm:grid-cols-2">
      {list.map((s) => {
        const on = isOn(s);
        return (
          <li key={s.id}>
            <label className={cx("flex cursor-pointer items-start gap-2.5 rounded-md border px-3 py-2", on ? "border-btn/50 bg-sign-wash/50" : "border-line", !s.enabled && "opacity-60")}>
              <input type="checkbox" checked={on} onChange={(e) => toggle(s, e.target.checked)} className="mt-1 size-4 accent-[var(--c-btn)]" disabled={!s.enabled} />
              <span className="min-w-0">
                <span className="block font-medium">{s.name}</span>
                <span className="block text-[12px] text-ink-3">
                  {!s.enabled ? "已停用" : s.available ? describe(s) : s.unavailableReason}
                </span>
              </span>
            </label>
          </li>
        );
      })}
    </ul>
  );
}

function describe(s: SourceView): string {
  const sites = Array.isArray(s.config.sites) ? (s.config.sites as string[]) : [];
  if (sites.length) return `限定 ${sites.length} 个域名：${sites.slice(0, 3).join("、")}${sites.length > 3 ? "等" : ""}`;
  return sourceKindText(s).type;
}
