/**
 * 补录舆情：采集源没抓到的重要帖子、公众号文章，粘贴链接自动抓标题和正文（抓不到就手动贴），
 * 或者只贴标题和正文，录入指定项目，和自动采集的一样交给 AI 研判。
 */
import { useEffect, useRef, useState } from "react";
import { CircleCheck, Info, LoaderCircle, TriangleAlert } from "lucide-react";
import { PLATFORM_LABEL, PLATFORMS, type MentionView, type Platform } from "../../../shared/types.ts";
import { api } from "../lib/api.ts";
import { fmtNum } from "../lib/format.ts";
import { Button, Dialog, Field, useToast } from "../ui.tsx";
import { useProjects } from "../App.tsx";

type Draft = {
  url: string;
  title: string;
  content: string;
  author: string | null;
  siteName: string | null;
  publishedAt: string | null;
  platform: Platform;
  fetched: "direct" | "deepseek" | null;
  error: string | null;
  existing: { mentionId: number; projectId: number; projectName: string; deleted: boolean }[];
};

export type ManualDone = { mentionId: number; created: boolean; restored: boolean; mention: MentionView };

type Form = { projectId: string; url: string; title: string; content: string; author: string; siteName: string; publishedAt: string; platform: Platform | "" };

const EMPTY: Form = { projectId: "", url: "", title: "", content: "", author: "", siteName: "", publishedAt: "", platform: "" };

/** ISO 时间 → datetime-local 输入框用的本地时间「2026-12-05T09:30」 */
function toLocalInput(iso: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function ManualEntryDialog({ open, onClose, projectId, onDone }: { open: boolean; onClose: () => void; projectId?: number | null; onDone: (r: ManualDone) => void }) {
  const toast = useToast();
  const { projects } = useProjects();
  const [form, setForm] = useState<Form>(EMPTY);
  const [fetching, setFetching] = useState(false);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [fetchError, setFetchError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const fetchedUrl = useRef("");

  useEffect(() => {
    if (!open) return;
    setForm({ ...EMPTY, projectId: projectId ? String(projectId) : projects.length === 1 ? String(projects[0]!.id) : "" });
    setDraft(null);
    setFetchError(null);
    fetchedUrl.current = "";
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps

  const set = <K extends keyof Form>(k: K, v: Form[K]) => setForm((f) => ({ ...f, [k]: v }));

  const fetchPage = async (url = form.url) => {
    const u = url.trim();
    if (!/^https?:\/\//i.test(u)) {
      setFetchError("链接要以 http:// 或 https:// 开头");
      return;
    }
    setFetching(true);
    setFetchError(null);
    try {
      const d = await api.post<Draft>("/api/manual/preview", { url: u });
      fetchedUrl.current = u;
      setDraft(d);
      // 抓到的只填空着的格子，已经手动填过的不覆盖
      setForm((f) => ({
        ...f,
        url: d.url,
        title: f.title || d.title,
        content: f.content || d.content,
        author: f.author || d.author || "",
        siteName: f.siteName || d.siteName || "",
        publishedAt: f.publishedAt || toLocalInput(d.publishedAt),
        platform: f.platform || d.platform,
      }));
    } catch (err) {
      setFetchError(err instanceof Error ? err.message : String(err));
    } finally {
      setFetching(false);
    }
  };

  const save = async () => {
    setSaving(true);
    try {
      const r = await api.post<ManualDone>("/api/mentions/manual", {
        projectId: Number(form.projectId),
        url: form.url.trim() || undefined,
        title: form.title,
        content: form.content,
        author: form.author,
        siteName: form.siteName,
        // 输入框是本地时间，转成带时区的时间再发，服务器在哪个时区都对
        publishedAt: form.publishedAt ? new Date(form.publishedAt).toISOString() : undefined,
        platform: form.platform || undefined,
      });
      const name = projects.find((p) => p.id === Number(form.projectId))?.name ?? "项目";
      toast(r.created ? `已补录到「${name}」，AI 研判完成后会更新分数` : r.restored ? `这条原本在回收站，已恢复到「${name}」` : `这条已经在「${name}」里了`);
      onDone(r);
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setSaving(false);
    }
  };

  const inProject = draft?.existing.find((e) => String(e.projectId) === form.projectId);
  const canSave = Boolean(form.projectId && form.title.trim()) && !fetching;
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="补录舆情"
      width={680}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            取消
          </Button>
          <Button variant="primary" busy={saving} disabled={!canSave} onClick={() => void save()}>
            {inProject && !inProject.deleted ? "已收录，去看看" : "补录并研判"}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <p className="text-[13px] leading-relaxed text-ink-2">采集源没抓到的重要帖子、公众号文章，可以在这里补进来，和自动采集的一样交给 AI 研判、进看板和统计。手动补录的不受排除词和黑名单限制。</p>
        <Field label="补录到哪个项目">
          <select className="field" value={form.projectId} onChange={(e) => set("projectId", e.target.value)}>
            <option value="">请选择</option>
            {projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </Field>
        <Field label="链接" hint="粘贴后自动抓取标题和正文；抓不到（要登录、有验证）就在下面手动贴。没有链接的可以留空，只填标题和正文。">
          <div className="flex gap-2">
            <input
              className="field"
              value={form.url}
              placeholder="https://mp.weixin.qq.com/s/…"
              onChange={(e) => set("url", e.target.value)}
              onPaste={(e) => {
                const text = e.clipboardData.getData("text").trim();
                if (/^https?:\/\/\S+$/i.test(text)) {
                  e.preventDefault();
                  set("url", text);
                  void fetchPage(text);
                }
              }}
              onBlur={() => form.url.trim() && form.url.trim() !== fetchedUrl.current && !fetching && void fetchPage()}
            />
            <Button disabled={!form.url.trim() || fetching} onClick={() => void fetchPage()}>
              {fetching ? <LoaderCircle className="size-4 motion-safe:animate-spin" aria-label="正在抓取" /> : "抓取"}
            </Button>
          </div>
        </Field>
        {fetchError && (
          <p className="flex items-start gap-1.5 text-[13px] text-high">
            <TriangleAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden />
            {fetchError}
          </p>
        )}
        {draft && (
          <div className="space-y-1.5 rounded-md bg-sunken px-3.5 py-2.5 text-[13px]">
            {draft.fetched ? (
              <p className="flex items-center gap-1.5">
                <CircleCheck className="size-3.5 text-ok" aria-hidden />
                已抓到正文 {fmtNum(draft.content.length)} 字{draft.fetched === "deepseek" ? "（DeepSeek 兜底）" : ""}，请确认下面的内容。
              </p>
            ) : (
              <p className="flex items-start gap-1.5">
                <TriangleAlert className="mt-0.5 size-3.5 shrink-0 text-mid" aria-hidden />
                <span>
                  没抓到正文{draft.error ? `：${draft.error}` : ""}。请把标题和正文复制进来{draft.title ? "（标题已经抓到了）" : ""}。
                </span>
              </p>
            )}
            {draft.existing.length > 0 && (
              <p className="flex items-start gap-1.5 text-ink-2">
                <Info className="mt-0.5 size-3.5 shrink-0" aria-hidden />
                <span>
                  这篇已经收录在：
                  {draft.existing.map((e) => `${e.projectName}${e.deleted ? "（在回收站，补录后恢复）" : ""}`).join("、")}
                </span>
              </p>
            )}
          </div>
        )}
        <Field label="标题">
          <input className="field" value={form.title} maxLength={200} onChange={(e) => set("title", e.target.value)} placeholder="必填" />
        </Field>
        <Field label="正文" hint="可以只贴和项目相关的段落；AI 按标题和正文研判。">
          <textarea className="field" rows={6} value={form.content} onChange={(e) => set("content", e.target.value)} placeholder="选填，建议贴上" />
        </Field>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="发布时间" hint="不填按现在">
            <input type="datetime-local" className="field" value={form.publishedAt} onChange={(e) => set("publishedAt", e.target.value)} />
          </Field>
          <Field label="平台">
            <select className="field" value={form.platform} onChange={(e) => set("platform", e.target.value as Platform | "")}>
              <option value="">{form.url.trim() ? "按链接判断" : "其他"}</option>
              {PLATFORMS.map((p) => (
                <option key={p} value={p}>
                  {PLATFORM_LABEL[p]}
                </option>
              ))}
            </select>
          </Field>
          <Field label="来源">
            <input className="field" value={form.siteName} maxLength={60} onChange={(e) => set("siteName", e.target.value)} placeholder="媒体或公众号名称" />
          </Field>
          <Field label="作者 / 账号">
            <input className="field" value={form.author} maxLength={80} onChange={(e) => set("author", e.target.value)} />
          </Field>
        </div>
      </div>
    </Dialog>
  );
}
