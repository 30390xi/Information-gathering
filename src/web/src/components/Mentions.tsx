import { useEffect, useRef, useState } from "react";
import { ExternalLink, RotateCcw, Copy, PanelRight } from "lucide-react";
import type { MentionDetail, MentionView } from "../../../shared/types.ts";
import { PLATFORM_LABEL, PUBLISHER_LABEL, SCORE_TEXT } from "../../../shared/types.ts";
import { api } from "../lib/api.ts";
import { fmtAgo, fmtNum, fmtTime } from "../lib/format.ts";
import { Button, Drawer, ErrorNote, RiskTag, ScoreTile, Spinner, TONE_TEXT, cx, toneOf, useToast } from "../ui.tsx";

type Patch = { state?: "new" | "read"; manualScore?: number | null; manualRelevant?: boolean | null; note?: string | null };

export async function patchMention(id: number, patch: Patch): Promise<MentionView> {
  return api.patch<MentionView>(`/api/mentions/${id}`, patch);
}

function metricText(m: MentionView["item"]["metrics"]): string[] {
  const out: string[] = [];
  if (m.views) out.push(`播放 ${fmtNum(m.views)}`);
  if (m.likes) out.push(`点赞 ${fmtNum(m.likes)}`);
  if (m.comments) out.push(`评论 ${fmtNum(m.comments)}`);
  if (m.shares) out.push(`转发 ${fmtNum(m.shares)}`);
  if (m.collects) out.push(`收藏 ${fmtNum(m.collects)}`);
  return out;
}

/** 快速校正：1–5 分、不相关、恢复 AI 结论 */
export function ScoreMenu({ m, onChange }: { m: MentionView; onChange: (v: MentionView) => void }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement | null>(null);
  const toast = useToast();
  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && setOpen(false);
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("mousedown", onDoc);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDoc);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);
  const apply = async (patch: Patch, done: string) => {
    try {
      onChange(await patchMention(m.id, patch));
      toast(done);
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), "error");
    }
    setOpen(false);
  };
  const corrected = m.manual.score !== null || m.manual.relevant !== null;
  return (
    <div ref={ref} className="relative">
      <button type="button" onClick={() => setOpen((o) => !o)} aria-expanded={open} aria-haspopup="menu" title="校正情感" className="rounded-md p-0.5 hover:bg-sunken">
        <ScoreTile tone={toneOf(m)} score={m.effective.score} />
      </button>
      {open && (
        <div role="menu" className="anim-fade absolute top-full left-0 z-20 mt-1 w-56 rounded-md border border-line bg-panel p-2 shadow-lg">
          <p className="mb-1.5 px-1 text-[12px] text-ink-3">改为</p>
          <div className="grid grid-cols-5 gap-1">
            {[1, 2, 3, 4, 5].map((s) => (
              <button
                key={s}
                type="button"
                role="menuitem"
                title={SCORE_TEXT[s]}
                onClick={() => void apply({ manualScore: s, manualRelevant: true }, `已改为 ${s} 分`)}
                className={cx("num rounded border py-1 text-[15px] font-semibold hover:border-ink-3", m.effective.score === s && m.effective.relevant !== false ? "border-btn bg-sign-wash" : "border-line")}
              >
                {s}
              </button>
            ))}
          </div>
          <div className="mt-1 flex justify-between px-1 text-[11px] text-ink-3">
            <span>差评</span>
            <span>中评</span>
            <span>好评</span>
          </div>
          <div className="mt-2 flex flex-col border-t border-line pt-1.5">
            <button type="button" role="menuitem" onClick={() => void apply({ manualRelevant: false }, "已标为不相关")} className="rounded px-1.5 py-1 text-left text-[13px] hover:bg-sunken">
              与本项目无关
            </button>
            {corrected && (
              <button type="button" role="menuitem" onClick={() => void apply({ manualScore: null, manualRelevant: null }, "已恢复 AI 结论")} className="rounded px-1.5 py-1 text-left text-[13px] hover:bg-sunken">
                恢复 AI 结论
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

export function MentionRow({ m, onChange, onOpen, showProject = false }: { m: MentionView; onChange: (v: MentionView) => void; onOpen: () => void; showProject?: boolean }) {
  const unread = m.state === "new";
  const markRead = () => {
    if (unread) void patchMention(m.id, { state: "read" }).then(onChange, () => undefined);
  };
  const corrected = m.manual.score !== null || m.manual.relevant !== null;
  const metrics = metricText(m.item.metrics);
  return (
    <li className="flex gap-3.5 px-4 py-3.5">
      <ScoreMenu m={m} onChange={onChange} />
      <div className="min-w-0 flex-1">
        <div className="flex items-start gap-2">
          <a
            href={m.item.url}
            target="_blank"
            rel="noreferrer noopener"
            onClick={markRead}
            className={cx("group min-w-0 flex-1 text-[15px] leading-snug text-ink no-underline", unread ? "font-semibold" : "font-normal")}
          >
            {unread && <span className="sr-only">未读：</span>}
            <span className="group-hover:underline">{m.item.title}</span>
            <ExternalLink className="ml-1 inline size-3.5 align-[-2px] text-ink-3" aria-label="在新窗口打开原文" />
          </a>
          <button
            type="button"
            onClick={() => {
              markRead();
              onOpen();
            }}
            className="inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-[13px] text-ink-2 hover:bg-sunken hover:text-ink"
          >
            <PanelRight className="size-3.5" aria-hidden />
            详情
          </button>
        </div>
        <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[13px] text-ink-3">
          {showProject && <span className="font-medium text-ink-2">{m.projectName}</span>}
          <span className="text-ink-2">{m.item.siteName || m.item.sourceName}</span>
          <span>{PLATFORM_LABEL[m.item.platform]}</span>
          {m.item.author && m.item.author !== m.item.siteName && <span>{m.item.author}</span>}
          <span title={`入库于 ${fmtTime(m.matchedAt)}`}>{fmtTime(m.item.publishedAt ?? m.item.firstSeenAt)}</span>
          {metrics.slice(0, 3).map((t) => (
            <span key={t} className="tnum">
              {t}
            </span>
          ))}
        </div>
        {(m.ai.summary || m.item.summary) && <p className="mt-1.5 line-clamp-2 max-w-[60em] text-[14px] leading-relaxed text-ink-2">{m.ai.summary || m.item.summary}</p>}
        <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px] text-ink-3">
          {m.ai.category && <span className="rounded bg-sunken px-1.5 py-0.5 text-ink-2">{m.ai.category}</span>}
          <RiskTag risk={m.ai.risk} />
          {m.ai.publisher && m.ai.publisher !== "unknown" && <span>{PUBLISHER_LABEL[m.ai.publisher]}发布</span>}
          {m.dupCount > 0 && <span>另有 {m.dupCount} 篇转载</span>}
          {corrected && <span className="text-ink-2">已人工校正</span>}
          {m.ai.status === "pending" && <span>等待 AI 研判</span>}
          {m.ai.status === "failed" && <span className="text-high">研判失败</span>}
          <span>命中「{m.terms.join("」「")}」</span>
        </div>
      </div>
    </li>
  );
}

export function MentionDrawer({ id, onClose, onChange }: { id: number | null; onClose: () => void; onChange: (v: MentionView) => void }) {
  const [data, setData] = useState<(MentionDetail & { related: MentionView[] }) | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState("");
  const toast = useToast();

  useEffect(() => {
    if (id === null) return;
    setData(null);
    setError(null);
    api.get<MentionDetail & { related: MentionView[] }>(`/api/mentions/${id}`).then(
      (d) => {
        setData(d);
        setNote(d.manual.note ?? "");
      },
      (err: unknown) => setError(err instanceof Error ? err.message : String(err)),
    );
  }, [id]);

  const apply = async (patch: Patch, done?: string) => {
    if (!data) return;
    try {
      const v = await patchMention(data.id, patch);
      setData({ ...data, ...v });
      onChange(v);
      if (done) toast(done);
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), "error");
    }
  };

  const reanalyze = async () => {
    if (!data) return;
    await api.post(`/api/mentions/${data.id}/reanalyze`);
    toast("已重新排队，AI 研判完成后会更新");
    setData({ ...data, ai: { ...data.ai, status: "pending" } });
  };

  const m = data;
  const tone = m ? toneOf(m) : "pending";
  return (
    <Drawer
      open={id !== null}
      onClose={onClose}
      title={
        m ? (
          <div>
            <p className="text-[13px] text-ink-3">{m.projectName}</p>
            <h2 className="mt-0.5 text-[18px] leading-snug font-semibold">{m.item.title}</h2>
          </div>
        ) : (
          <span className="text-ink-3">舆情详情</span>
        )
      }
      footer={
        m && (
          <>
            <Button icon={<Copy className="size-4" aria-hidden />} onClick={() => void navigator.clipboard?.writeText(m.item.url).then(() => toast("链接已复制"))}>
              复制链接
            </Button>
            <Button icon={<RotateCcw className="size-4" aria-hidden />} onClick={() => void reanalyze()}>
              重新研判
            </Button>
            <a href={m.item.url} target="_blank" rel="noreferrer noopener" className="inline-flex h-9 items-center gap-1.5 rounded-md bg-btn px-3.5 text-sm font-medium text-btn-ink no-underline hover:bg-btn-2">
              <ExternalLink className="size-4" aria-hidden />
              打开原文
            </a>
          </>
        )
      }
    >
      {error && <ErrorNote message={error} />}
      {!m && !error && <Spinner />}
      {m && (
        <div className="space-y-6">
          <section aria-label="AI 研判" className="flex gap-4 rounded-lg border border-line p-4">
            <ScoreTile tone={tone} score={m.effective.score} />
            <div className="min-w-0 flex-1 space-y-1.5">
              <p className="font-semibold">
                {TONE_TEXT[tone]}
                {m.effective.score && tone !== "irrelevant" ? <span className="ml-2 font-normal text-ink-2">{SCORE_TEXT[m.effective.score]}</span> : null}
                {(m.manual.score !== null || m.manual.relevant !== null) && <span className="ml-2 text-[13px] font-normal text-ink-3">（人工校正，AI 原判 {m.ai.score ?? "–"} 分）</span>}
              </p>
              {m.ai.summary && <p className="text-ink">{m.ai.summary}</p>}
              {m.ai.reason && <p className="text-[13px] text-ink-2">理由：{m.ai.reason}</p>}
              <div className="flex flex-wrap items-center gap-x-4 gap-y-1 pt-1 text-[13px] text-ink-2">
                {m.ai.category && <span>类别：{m.ai.category}</span>}
                <RiskTag risk={m.ai.risk} />
                {m.ai.publisher && <span>发布主体：{PUBLISHER_LABEL[m.ai.publisher]}</span>}
              </div>
              <p className="text-[12px] text-ink-3">
                {m.ai.status === "done" && `由 ${m.ai.model ?? "AI"} 于 ${fmtAgo(m.ai.at)}研判`}
                {m.ai.status === "pending" && (m.item.contentStatus === "pending" ? "正在抓取正文，抓完后再研判" : "等待 AI 研判")}
                {m.ai.status === "failed" && <span className="text-high">研判失败：{m.ai.error}</span>}
                {m.ai.status === "skipped" && "这个项目关闭了 AI 研判"}
              </p>
            </div>
          </section>

          <section aria-labelledby="fix-title">
            <h3 id="fix-title" className="mb-2 text-[14px] font-semibold">
              人工校正
            </h3>
            <div className="flex flex-wrap items-center gap-1.5">
              {[1, 2, 3, 4, 5].map((s) => (
                <button
                  key={s}
                  type="button"
                  onClick={() => void apply({ manualScore: s, manualRelevant: true }, `已改为 ${s} 分`)}
                  aria-pressed={m.manual.score === s}
                  className={cx("num h-9 w-10 rounded-md border text-[15px] font-semibold hover:border-ink-3", m.manual.score === s ? "border-btn bg-sign-wash" : "border-line")}
                >
                  {s}
                </button>
              ))}
              <Button onClick={() => void apply({ manualRelevant: m.manual.relevant === false ? null : false }, m.manual.relevant === false ? "已取消「不相关」" : "已标为不相关")}>
                {m.manual.relevant === false ? "取消不相关" : "与本项目无关"}
              </Button>
              {(m.manual.score !== null || m.manual.relevant !== null) && (
                <Button variant="ghost" onClick={() => void apply({ manualScore: null, manualRelevant: null }, "已恢复 AI 结论")}>
                  恢复 AI 结论
                </Button>
              )}
            </div>
            <p className="mt-2 text-[12px] text-ink-3">校正结果会作为示例交给 AI，之后同类内容的打分会更贴近你的口径。</p>
            <textarea
              className="field mt-3"
              rows={2}
              placeholder="备注（例如处理进展），失焦自动保存"
              value={note}
              onChange={(e) => setNote(e.target.value)}
              onBlur={() => note !== (m.manual.note ?? "") && void apply({ note: note || null }, "备注已保存")}
            />
          </section>

          <section aria-label="基本信息">
            <dl className="grid grid-cols-[6em_1fr] gap-x-3 gap-y-1.5 text-[13px]">
              <Meta label="来源">{m.item.siteName || "–"}</Meta>
              <Meta label="作者">{m.item.author || "–"}</Meta>
              <Meta label="平台">{PLATFORM_LABEL[m.item.platform]}</Meta>
              <Meta label="发布时间">{fmtTime(m.item.publishedAt) || "未知"}</Meta>
              <Meta label="入库时间">{fmtTime(m.matchedAt)}</Meta>
              <Meta label="采集渠道">
                {m.item.sourceName}
                {m.query ? `，搜索词「${m.query}」` : ""}
                {m.via === "rematch" ? "（规则调整后补录）" : ""}
              </Meta>
              <Meta label="命中词">{m.terms.join("、")}</Meta>
              {metricText(m.item.metrics).length > 0 && <Meta label="互动">{metricText(m.item.metrics).join("，")}</Meta>}
              <Meta label="原文链接">
                <a href={m.item.url} target="_blank" rel="noreferrer noopener" className="break-all text-ink-2 underline-offset-2 hover:underline">
                  {m.item.url}
                </a>
              </Meta>
            </dl>
          </section>

          <section aria-labelledby="content-title">
            <h3 id="content-title" className="mb-2 text-[14px] font-semibold">
              正文
            </h3>
            {m.content ? (
              <div className="prose-zh text-[15px] text-ink">{m.content}</div>
            ) : (
              <>
                {m.item.summary && <div className="prose-zh text-[15px] text-ink">{m.item.summary}</div>}
                <p className="mt-2 text-[13px] text-ink-3">
                  {m.item.contentStatus === "pending"
                    ? "正文正在抓取。"
                    : m.item.contentStatus === "failed"
                      ? "正文没抓到（网站拦截或页面结构特殊），AI 按标题和摘要研判。"
                      : m.item.contentStatus === "skipped"
                        ? "这类平台的内容就是上面的文字，不另抓正文。"
                        : "没有正文。"}
                </p>
              </>
            )}
          </section>

          {m.related.length > 0 && (
            <section aria-labelledby="rel-title">
              <h3 id="rel-title" className="mb-2 text-[14px] font-semibold">
                同一报道的其它转载（{m.related.length}）
              </h3>
              <ul className="list-none space-y-1 p-0 text-[13px]">
                {m.related.map((r) => (
                  <li key={r.id} className="flex gap-2">
                    <span className="w-24 shrink-0 truncate text-ink-3">{r.item.siteName || r.item.sourceName}</span>
                    <a href={r.item.url} target="_blank" rel="noreferrer noopener" className="truncate text-ink no-underline hover:underline">
                      {r.item.title}
                    </a>
                  </li>
                ))}
              </ul>
            </section>
          )}
        </div>
      )}
    </Drawer>
  );
}

function Meta({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <>
      <dt className="text-ink-3">{label}</dt>
      <dd className="min-w-0 text-ink">{children}</dd>
    </>
  );
}
