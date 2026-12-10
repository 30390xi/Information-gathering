/**
 * 关键词库：导入《西藏文旅舆情监测关键词库》（Excel）和《负面舆情关键词》（Word），按类别增删改，
 * 再一键生成项目的关键词规则（先用最近 30 天的内容预览命中情况）。
 */
import { useEffect, useRef, useState } from "react";
import { Plus, Sparkles, Trash2, Upload } from "lucide-react";
import type { KeywordCategory, KeywordLibrary, KeywordRole, KeywordTerm } from "../../../shared/types.ts";
import { KEYWORD_ROLE_TEXT, REGIONS } from "../../../shared/types.ts";
import { api, qs } from "../lib/api.ts";
import { useApi } from "../lib/hooks.ts";
import { fmtTime } from "../lib/format.ts";
import { Button, Empty, ErrorNote, Field, Panel, Segmented, Spinner, Toggle, cx, useToast } from "../ui.tsx";
import { useProjects } from "../App.tsx";

type RulesPreview = {
  rules: { keywords: string[]; excludeWords: string[]; searchQueries: string[]; stats: { standalone: number; combined: number; exclude: number } };
  preview: { scanned: number; matched: number; samples: { title: string; url: string; siteName: string | null; publishedAt: string | null }[] };
};

const ROLES = Object.keys(KEYWORD_ROLE_TEXT) as KeywordRole[];

function CategoryEditor({ cat, onChange, onDelete }: { cat: KeywordCategory; onChange: (c: KeywordCategory) => void; onDelete: () => void }) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState(() => cat.terms.map((t) => t.term).join("\n"));
  useEffect(() => setText(cat.terms.map((t) => t.term).join("\n")), [cat.terms]);
  const commit = () => {
    const meta = new Map(cat.terms.map((t) => [t.term, t]));
    const terms: KeywordTerm[] = [];
    for (const line of text.split(/\n/)) {
      const term = line.trim();
      if (!term || terms.some((t) => t.term === term)) continue;
      terms.push(meta.get(term) ?? { term, group: "", note: "", priority: "", region: null });
    }
    onChange({ ...cat, terms });
  };
  const regions = cat.terms.filter((t) => t.region).length;
  const internal = cat.terms.filter((t) => /内部/.test(t.priority)).length;
  return (
    <li className="px-4 py-3">
      <div className="flex flex-wrap items-center gap-3">
        <Toggle checked={cat.enabled} onChange={(v) => onChange({ ...cat, enabled: v })} label={`启用「${cat.name}」`} />
        <input className="field !h-8 !w-48 !py-0" value={cat.name} aria-label="类别名称" onChange={(e) => onChange({ ...cat, name: e.target.value })} />
        <select className="field !h-8 !w-64 !py-0" value={cat.role} aria-label="用途" onChange={(e) => onChange({ ...cat, role: e.target.value as KeywordRole })}>
          {ROLES.map((r) => (
            <option key={r} value={r}>
              {KEYWORD_ROLE_TEXT[r]}
            </option>
          ))}
        </select>
        <span className="tnum text-[13px] text-ink-2">
          {cat.terms.length} 个词{regions ? `，${regions} 个标了地市` : ""}
          {internal ? `，${internal} 个内部专用` : ""}
        </span>
        <span className="flex-1" />
        <Button size="sm" variant="ghost" onClick={() => setOpen((o) => !o)}>
          {open ? "收起" : "编辑词条"}
        </Button>
        <Button size="sm" variant="ghost" icon={<Trash2 className="size-3.5" aria-hidden />} onClick={onDelete} aria-label={`删除类别「${cat.name}」`} />
      </div>
      {open && (
        <div className="mt-2.5">
          <textarea className="field font-mono text-[13px]" rows={Math.min(Math.max(cat.terms.length + 1, 6), 18)} value={text} onChange={(e) => setText(e.target.value)} onBlur={commit} />
          <p className="mt-1 text-[12px] text-ink-3">
            一行一个词；组合规则也一行一条，写法：<code>西藏 && (景区 || 景点)</code>、<code>西藏 && (招标 || 中标) -(旅游 || 文旅)</code>。失焦后暂存，点上方「保存词库」生效。
          </p>
          {cat.terms.some((t) => t.group || t.region || t.priority) && (
            <details className="mt-2 text-[13px]">
              <summary className="cursor-pointer text-ink-2">查看子类、所在地市、优先级</summary>
              <div className="mt-1 max-h-72 overflow-y-auto">
                <table className="w-full">
                  <tbody className="divide-y divide-line">
                    {cat.terms.map((t) => (
                      <tr key={t.term}>
                        <td className="py-1 pr-3">{t.term}</td>
                        <td className="py-1 pr-3 text-ink-2">{t.group}</td>
                        <td className="py-1 pr-3 text-ink-2">{t.region ?? ""}</td>
                        <td className={cx("py-1", /内部/.test(t.priority) ? "text-high" : "text-ink-3")}>{t.priority}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </details>
          )}
        </div>
      )}
    </li>
  );
}

function ApplyPanel({ library }: { library: KeywordLibrary }) {
  const toast = useToast();
  const { projects, reload } = useProjects();
  const [includeInternal, setIncludeInternal] = useState(false);
  const [region, setRegion] = useState("");
  const [preview, setPreview] = useState<RulesPreview | null>(null);
  const [projectId, setProjectId] = useState("");
  const [regions, setRegions] = useState(false);
  const [busy, setBusy] = useState(false);
  const run = async () => {
    setBusy(true);
    try {
      setPreview(await api.post<RulesPreview>("/api/tibet/keywords/rules", { includeInternal, region: region || null }));
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setBusy(false);
    }
  };
  const apply = async () => {
    if (!confirm(projectId ? "用关键词库生成的规则替换这个项目的主体词、限定词、排除词和搜索词？" : "新建（或更新同名的）「西藏文旅（全域）」项目？")) return;
    setBusy(true);
    try {
      const r = await api.post<{ projects: { id: number; name: string }[] }>("/api/tibet/keywords/apply", { projectId: projectId ? Number(projectId) : null, includeInternal, regions });
      toast(`已应用到 ${r.projects.map((p) => p.name).join("、")}，正在重新匹配并采集`);
      await reload();
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setBusy(false);
    }
  };
  if (!library.categories.length) return null;
  return (
    <Panel title="生成项目规则">
      <p className="mb-3 max-w-[62em] text-[14px] text-ink-2">
        本身点明了西藏地名的词（「布达拉宫景区」「拉萨市文化和旅游局」）和组合规则命中即收录；主题词、风险词、业态词等通用词和区域词组合成「(区域词) && (主题词)」，避免「冰川」「投诉」把全国的内容收进来；排除规则原样作为排除词。「内部专用」的词默认不进规则。
      </p>
      <div className="flex flex-wrap items-center gap-4">
        <label className="flex items-center gap-2 text-[14px]">
          <Toggle checked={includeInternal} onChange={setIncludeInternal} label="包含内部专用词" />
          包含「内部专用」词
        </label>
        <label className="flex items-center gap-2 text-[14px]">
          预览范围
          <select className="field !h-8 !w-auto !py-0" value={region} onChange={(e) => setRegion(e.target.value)}>
            <option value="">全域</option>
            {REGIONS.map((r) => (
              <option key={r} value={r}>
                {r}
              </option>
            ))}
          </select>
        </label>
        <Button busy={busy && !preview} icon={<Sparkles className="size-4" aria-hidden />} onClick={() => void run()}>
          生成并预览
        </Button>
      </div>
      {preview && (
        <div className="mt-4 space-y-3 text-[14px]">
          <p>
            主体词 {preview.rules.keywords.length} 条（其中命中即收录 {preview.rules.stats.standalone} 条、区域组合规则 {preview.rules.stats.combined} 条），排除规则 {preview.rules.stats.exclude} 条，搜索词{" "}
            {preview.rules.searchQueries.length} 个。用最近 30 天已入库的 {preview.preview.scanned} 条内容试了一下，会收录 <b>{preview.preview.matched}</b> 条。
          </p>
          {preview.preview.samples.length > 0 && (
            <ul className="list-disc pl-5 text-[13px] text-ink-2">
              {preview.preview.samples.map((s) => (
                <li key={s.url}>
                  {s.title}
                  <span className="text-ink-3"> · {s.siteName ?? ""} {fmtTime(s.publishedAt)}</span>
                </li>
              ))}
            </ul>
          )}
          <p className="text-[13px] text-ink-3">搜索词：{preview.rules.searchQueries.join("、")}</p>
          <div className="flex flex-wrap items-end gap-4 border-t border-line pt-3">
            <Field label="应用到">
              <select className="field" value={projectId} onChange={(e) => setProjectId(e.target.value)}>
                <option value="">新建「西藏文旅（全域）」项目</option>
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </Field>
            <label className="flex items-center gap-2 pb-2 text-[14px]">
              <Toggle checked={regions} onChange={setRegions} label="同时为七地市各建一个项目" />
              同时为七地市各建一个项目（看板里分地市看）
            </label>
            <div className="pb-1">
              <Button variant="primary" busy={busy} onClick={() => void apply()}>
                应用
              </Button>
            </div>
          </div>
        </div>
      )}
    </Panel>
  );
}

export function KeywordLibraryPage() {
  const toast = useToast();
  const lib = useApi<KeywordLibrary>("/api/tibet/keywords");
  const [draft, setDraft] = useState<KeywordLibrary | null>(null);
  const [mode, setMode] = useState<"replace" | "merge">("replace");
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    if (lib.data) setDraft(lib.data);
  }, [lib.data]);
  const dirty = Boolean(draft && lib.data && JSON.stringify(draft.categories) !== JSON.stringify(lib.data.categories));

  const upload = async (file: File | null) => {
    if (!file) return;
    if (mode === "replace" && draft?.categories.length && !confirm("替换整个词库？（选「合并」只替换同名类别）")) return;
    setBusy(true);
    try {
      const res = await fetch(`/api/upload/keywords${qs({ name: file.name, mode })}`, { method: "POST", body: await file.arrayBuffer(), credentials: "same-origin" });
      const data = (await res.json()) as KeywordLibrary & { error?: string };
      if (!res.ok) throw new Error(data.error ?? `导入失败（HTTP ${res.status}）`);
      lib.setData(data);
      toast(`导入完成：${data.categories.length} 个类别，${data.categories.reduce((n, c) => n + c.terms.length, 0)} 个词`);
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setBusy(false);
      if (input.current) input.current.value = "";
    }
  };
  const save = async () => {
    if (!draft) return;
    setBusy(true);
    try {
      lib.setData(await api.put<KeywordLibrary>("/api/tibet/keywords", draft));
      toast("词库已保存；已有内容的风险标签、地市会在后台重新标注");
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setBusy(false);
    }
  };
  const total = draft?.categories.reduce((n, c) => n + c.terms.length, 0) ?? 0;
  return (
    <div className="max-w-[1180px] space-y-4">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-[26px] font-bold">关键词库</h1>
          <p className="mt-1.5 max-w-[62em] text-ink-2">
            导入《西藏文旅舆情监测关键词库》（Excel，按工作表分类）和《负面舆情关键词》（Word），可随时增删改。词库用于生成项目规则；景区、区域词里标了所在地市的用于判断地市；风险词给内容打风险子类标签。
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Segmented
            size="sm"
            label="导入方式"
            value={mode}
            onChange={setMode}
            options={[
              { value: "replace", label: "替换" },
              { value: "merge", label: "合并" },
            ]}
          />
          <input ref={input} type="file" accept=".xlsx,.docx" className="hidden" onChange={(e) => void upload(e.target.files?.[0] ?? null)} />
          <Button icon={<Upload className="size-4" aria-hidden />} busy={busy} onClick={() => input.current?.click()}>
            导入 Excel / Word
          </Button>
          <Button variant="primary" disabled={!dirty} busy={busy} onClick={() => void save()}>
            保存词库
          </Button>
        </div>
      </header>
      {lib.error && <ErrorNote message={lib.error} onRetry={() => void lib.reload()} />}
      {!draft && !lib.error && <Spinner />}
      {draft && (
        <Panel
          title={draft.categories.length ? `${draft.name || "关键词库"}：${draft.categories.length} 类、${total} 个词` : "关键词库"}
          actions={
            <Button
              size="sm"
              icon={<Plus className="size-3.5" aria-hidden />}
              onClick={() => setDraft({ ...draft, categories: [...draft.categories, { id: `c-new-${Date.now()}`, name: "新类别", role: "topic", enabled: true, terms: [] }] })}
            >
              新增类别
            </Button>
          }
          bodyClass="p-0"
        >
          {!draft.categories.length ? (
            <div className="px-4">
              <Empty title="还没有导入关键词库">点右上角「导入 Excel / Word」，选择 KeyWordsOfPublicOpinion 文件夹里的《西藏文旅舆情监测关键词库_v2.xlsx》。</Empty>
            </div>
          ) : (
            <ul className="divide-y divide-line">
              {draft.categories.map((c, i) => (
                <CategoryEditor
                  key={c.id}
                  cat={c}
                  onChange={(next) => setDraft({ ...draft, categories: draft.categories.map((x, k) => (k === i ? next : x)) })}
                  onDelete={() => confirm(`删除类别「${c.name}」？`) && setDraft({ ...draft, categories: draft.categories.filter((_, k) => k !== i) })}
                />
              ))}
            </ul>
          )}
          {draft.updatedAt && <p className="border-t border-line px-4 py-2 text-[12px] text-ink-3">上次保存：{fmtTime(draft.updatedAt)}</p>}
        </Panel>
      )}
      {lib.data && <ApplyPanel library={lib.data} />}
    </div>
  );
}
