import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Ban, ChevronDown, ChevronLeft, ChevronRight, ChevronUp, Copy, ExternalLink, PanelRight, RotateCcw } from "lucide-react";
import type { MentionDetail, MentionView, Paged, TextHit } from "../../../shared/types.ts";
import { GENRES, MEDIA_LEVEL_TEXT, OPINION_LEVEL_TEXT, PLATFORM_LABEL, PUBLISHER_LABEL, REGION_TAGS, SCORE_TEXT } from "../../../shared/types.ts";
import { LEVEL_CLASS, useMediaNames } from "../lib/tibet.ts";
import { api } from "../lib/api.ts";
import { copyText } from "../lib/clipboard.ts";
import { BlockDialog, canBlockDomain, type BlockTarget } from "./Blocklist.tsx";
import { useMediaQuery } from "../lib/hooks.ts";
import { fmtAgo, fmtNum, fmtTime } from "../lib/format.ts";
import { Button, Drawer, ErrorNote, OriginLink, RiskTag, ScoreTile, Spinner, TONE_TEXT, cx, toneOf, useToast } from "../ui.tsx";

type Patch = { state?: "new" | "read"; manualScore?: number | null; manualRelevant?: boolean | null; note?: string | null };

export async function patchMention(id: number, patch: Patch): Promise<MentionView> {
  return api.patch<MentionView>(`/api/mentions/${id}`, patch);
}

function metricText(m: MentionView["item"]["metrics"]): string[] {
  const out: string[] = [];
  if (m.views) out.push(`阅读 ${fmtNum(m.views)}`);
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
          <OriginLink url={m.item.url} onClick={markRead} className={cx("group min-w-0 flex-1 text-[15px] leading-snug text-ink no-underline", unread ? "font-semibold" : "font-normal")}>
            {unread && <span className="sr-only">未读：</span>}
            <span className={m.item.url ? "group-hover:underline" : ""}>{m.item.title}</span>
            {m.item.url && <ExternalLink className="ml-1 inline size-3.5 align-[-2px] text-ink-3" aria-label="在新窗口打开原文" />}
          </OriginLink>
          <button
            type="button"
            onClick={onOpen}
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
          {m.item.metrics.rating !== undefined && <span className="tnum text-ink-2">游客打分 {m.item.metrics.rating}/5</span>}
          {m.item.spread.reads > 0 && <span className="tnum">阅读 {fmtNum(m.item.spread.reads)}</span>}
          {m.item.spread.interactions > 0 && (
            <span className="tnum" title={metrics.join("，")}>
              互动 {fmtNum(m.item.spread.interactions)}
            </span>
          )}
          {m.item.spread.reprints > 0 && !m.item.spread.shares && <span className="tnum">转载 {m.item.spread.reprints}</span>}
        </div>
        {(m.ai.summary || m.item.summary) && <p className="mt-1.5 line-clamp-2 max-w-[60em] text-[14px] leading-relaxed text-ink-2">{m.ai.summary || m.item.summary}</p>}
        <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px] text-ink-3">
          {m.level && <span className={cx("rounded border px-1.5 py-px", LEVEL_CLASS[m.level])}>{OPINION_LEVEL_TEXT[m.level]}</span>}
          {m.item.tags.heavy && <span className="rounded border border-sign px-1.5 py-px font-medium text-sign">重磅</span>}
          {m.item.tags.region && <span className="rounded bg-sunken px-1.5 py-0.5 text-ink-2">{m.item.tags.region}</span>}
          {m.item.tags.media && <span className="rounded bg-sign-wash px-1.5 py-0.5 text-ink">{m.item.tags.media}</span>}
          {m.ai.category && <span className="rounded bg-sunken px-1.5 py-0.5 text-ink-2">{m.ai.category}</span>}
          <RiskTag risk={m.ai.risk} />
          {m.ai.publisher && m.ai.publisher !== "unknown" && <span>{PUBLISHER_LABEL[m.ai.publisher]}发布</span>}
          {m.dupCount > 0 && <span>另有 {m.dupCount} 篇转载</span>}
          {corrected && <span className="text-ink-2">已人工校正</span>}
          {m.ai.status === "pending" && <span>等待 AI 研判</span>}
          {m.ai.status === "failed" && <span className="text-high">研判失败</span>}
          {m.via === "manual" ? (
            <span>手动补录</span>
          ) : m.via === "page" ? (
            <span>景点页点评</span>
          ) : (
            m.terms.length > 0 && (
              <span>
                命中「{m.terms.slice(0, 6).map((t) => (t.length > 36 ? `${t.slice(0, 36)}…` : t)).join("」「")}」{m.terms.length > 6 ? ` 等 ${m.terms.length} 项` : ""}
              </span>
            )
          )}
        </div>
      </div>
    </li>
  );
}

/* ------------------------------------------------------------------ *
 * 详情抽屉：上一条 / 下一条、快捷键校正、正文命中词高亮
 * ------------------------------------------------------------------ */

export type DrawerNav = {
  /** 当前条在整个列表里是第几条（从 1 开始）；列表刷新后找不到它时为 null */
  position: number | null;
  total: number;
  prev: (() => void) | null;
  next: (() => void) | null;
};

/**
 * 列表页给详情抽屉用的「上一条 / 下一条」：在当前页里移动，到了页首、页尾自动翻页，打开新一页的最后一条或第一条。
 * 当前条被列表刷新掉了（比如只看未读），就从它原来的位置接着往下走。
 */
export function useMentionNav(paged: Paged<MentionView> | null, setPage: (page: number) => void) {
  const [openId, setOpenIdState] = useState<number | null>(null);
  // 翻页后要打开的那一条。记下目标页：翻页途中当前页的数据也会变（比如标为已读），那时不能动
  const pending = useRef<{ page: number; edge: "first" | "last" } | null>(null);
  const lastIndex = useRef(0);
  useEffect(() => {
    const want = pending.current;
    if (!want || !paged || paged.page !== want.page) return;
    const items = paged.items;
    if (items.length) setOpenIdState(want.edge === "first" ? items[0]!.id : items[items.length - 1]!.id);
    pending.current = null;
  }, [paged]);
  const setOpenId = useCallback((id: number | null) => {
    if (id === null) pending.current = null; // 翻页途中关掉了抽屉，新一页加载完就不要再打开
    setOpenIdState(id);
  }, []);

  let nav: DrawerNav | null = null;
  if (openId !== null && paged) {
    const items = paged.items;
    const index = items.findIndex((m) => m.id === openId);
    if (index >= 0) lastIndex.current = index;
    const base = Math.min(lastIndex.current, items.length);
    const nextIdx = index >= 0 ? index + 1 : base;
    const prevIdx = index >= 0 ? index - 1 : base - 1;
    const turn = (page: number, edge: "first" | "last") => () => {
      pending.current = { page, edge };
      setPage(page);
    };
    nav = {
      position: index >= 0 ? (paged.page - 1) * paged.pageSize + index + 1 : null,
      total: paged.total,
      next: nextIdx < items.length ? () => setOpenIdState(items[nextIdx]!.id) : paged.page * paged.pageSize < paged.total ? turn(paged.page + 1, "first") : null,
      prev: prevIdx >= 0 ? () => setOpenIdState(items[prevIdx]!.id) : paged.page > 1 ? turn(paged.page - 1, "last") : null,
    };
  }
  return { openId, setOpenId, nav };
}

type Detail = MentionDetail & { related: MentionView[] };
const AUTO_NEXT_KEY = "yq_auto_next";

export function MentionDrawer({
  id,
  onClose,
  onChange,
  nav,
  onBulkChange,
}: {
  id: number | null;
  onClose: () => void;
  onChange: (v: MentionView) => void;
  nav?: DrawerNav | null;
  /** 一次改了好几条（屏蔽作者 / 网站并清理已收录的）：列表页重新加载 */
  onBulkChange?: () => void;
}) {
  const [data, setData] = useState<Detail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState("");
  const [hit, setHit] = useState<number | null>(null);
  const [autoNext, setAutoNext] = useState(() => localStorage.getItem(AUTO_NEXT_KEY) === "1");
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const prevId = useRef<number | null>(null);
  const [blockTarget, setBlockTarget] = useState<BlockTarget | null>(null);
  // 屏蔽并清理后，当前这条已经进了回收站：等列表重新加载（列表里找不到它了）再跳到下一条
  const advanceAfterPurge = useRef(false);
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const reduced = useMediaQuery("(prefers-reduced-motion: reduce)");
  const toast = useToast();

  useEffect(() => {
    advanceAfterPurge.current = false;
    if (id === null) {
      prevId.current = null;
      return;
    }
    // 新打开时不显示上一次的内容；上一条 / 下一条切换时先保留当前内容（变淡），新内容到了再换，不闪
    if (prevId.current === null) setData(null);
    prevId.current = id;
    let cancelled = false;
    setError(null);
    api.get<Detail>(`/api/mentions/${id}`).then(
      (d) => {
        if (cancelled) return;
        setData(d);
        setNote(d.manual.note ?? "");
        setHit(null);
        bodyRef.current?.scrollTo({ top: 0 });
        // 打开详情就算已读
        if (d.state === "new") {
          patchMention(d.id, { state: "read" }).then(
            (v) => {
              setData((cur) => (cur && cur.id === v.id ? { ...cur, ...v } : cur));
              onChangeRef.current(v);
            },
            () => undefined,
          );
        }
      },
      (err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      },
    );
    return () => {
      cancelled = true;
    };
  }, [id]);

  // 切换途中（显示的还是上一条）不接受校正，免得改到上一条上
  const current = data && data.id === id ? data : null;
  const loading = id !== null && !current && !error;

  const apply = async (patch: Patch, done?: string, advance = false) => {
    if (!current) return;
    try {
      const v = await patchMention(current.id, patch);
      setData((cur) => (cur && cur.id === v.id ? { ...cur, ...v } : cur));
      onChangeRef.current(v);
      if (done) toast(done);
      if (advance && autoNext) nav?.next?.();
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), "error");
    }
  };
  // 改了地市、发布媒体等标注后重新读一次（等级、重磅跟着变）
  const refresh = async () => {
    if (!current) return;
    const d = await api.get<Detail>(`/api/mentions/${current.id}`);
    setData((cur) => (cur && cur.id === d.id ? d : cur));
    onChangeRef.current(d);
  };
  const setScore = (s: number) => void apply({ manualScore: s, manualRelevant: true }, `已改为 ${s} 分`, true);
  const toggleIrrelevant = () => {
    if (!current) return;
    const undo = current.manual.relevant === false;
    void apply({ manualRelevant: undo ? null : false }, undo ? "已取消「不相关」" : "已标为不相关", !undo);
  };
  const corrected = Boolean(current && (current.manual.score !== null || current.manual.relevant !== null));
  const restoreAi = () => corrected && void apply({ manualScore: null, manualRelevant: null }, "已恢复 AI 结论");

  const reanalyze = async () => {
    if (!current) return;
    await api.post(`/api/mentions/${current.id}/reanalyze`);
    toast("已重新排队，AI 研判完成后会更新");
    setData((cur) => (cur && cur.id === current.id ? { ...cur, ai: { ...cur.ai, status: "pending" } } : cur));
  };

  // 正文（没有正文时是摘要）里的命中处：← → 依次定位
  const body = current ? (current.content ? { text: current.content, hits: current.highlights.content } : { text: current.item.summary, hits: current.highlights.summary }) : null;
  const hitCount = body?.hits.length ?? 0;
  const goHit = (dir: 1 | -1) => {
    if (!hitCount) return;
    const next = hit === null ? (dir === 1 ? 0 : hitCount - 1) : (hit + dir + hitCount) % hitCount;
    setHit(next);
    bodyRef.current?.querySelector(`[data-hit="${next}"]`)?.scrollIntoView({ block: "center", behavior: reduced ? "auto" : "smooth" });
  };

  // 快捷键：↑ ↓ 上一条 / 下一条，← → 命中处，1–5 改分，X 不相关，0 恢复 AI 结论（在备注里打字时不生效）
  useEffect(() => {
    if (id === null) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || e.isComposing) return;
      // 屏蔽对话框开着时不响应（在里面选范围按的方向键、数字不能作用到后面这条上）
      if (blockTarget || isTyping(e.target)) return;
      const run = (fn: (() => void) | null | undefined) => {
        if (!fn) return;
        e.preventDefault();
        fn();
      };
      const k = e.key;
      if (k === "ArrowDown") run(nav?.next);
      else if (k === "ArrowUp") run(nav?.prev);
      else if (k === "ArrowRight") run(hitCount ? () => goHit(1) : null);
      else if (k === "ArrowLeft") run(hitCount ? () => goHit(-1) : null);
      else if (/^[1-5]$/.test(k)) run(() => setScore(Number(k)));
      else if (k === "x" || k === "X") run(toggleIrrelevant);
      else if (k === "0") run(restoreAi);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  useEffect(() => {
    if (!advanceAfterPurge.current || !nav || nav.position !== null) return;
    advanceAfterPurge.current = false;
    if (nav.next) nav.next();
    else onClose();
  });

  const blocked = (r: { purged: number }) => {
    setBlockTarget(null);
    if (!r.purged) return;
    if (onBulkChange && nav) {
      advanceAfterPurge.current = true;
      onBulkChange();
    } else {
      onBulkChange?.();
      onClose();
    }
  };

  const m = data;
  const tone = m ? toneOf(m) : "pending";
  return (
    <Drawer
      open={id !== null}
      onClose={onClose}
      bodyRef={bodyRef}
      title={
        <div>
          <div className="flex items-center justify-between gap-3">
            <p className="min-w-0 truncate text-[13px] text-ink-3">{m ? m.projectName : "舆情详情"}</p>
            {nav && <NavButtons nav={nav} />}
          </div>
          {m && (
            <h2 className={cx("mt-0.5 text-[18px] leading-snug font-semibold", loading && "opacity-60")}>
              <Marked text={m.item.title} hits={m.highlights.title} />
            </h2>
          )}
        </div>
      }
      footer={
        m && (
          <>
            {m.item.url && (
              <Button icon={<Copy className="size-4" aria-hidden />} onClick={() => void copyText(m.item.url).then((ok) => toast(ok ? "链接已复制" : "复制失败", ok ? "ok" : "error"))}>
                复制链接
              </Button>
            )}
            <Button icon={<RotateCcw className="size-4" aria-hidden />} disabled={!current} onClick={() => void reanalyze()}>
              重新研判
            </Button>
            {m.item.url && (
              <a href={m.item.url} target="_blank" rel="noreferrer noopener" className="inline-flex h-9 items-center gap-1.5 rounded-md bg-btn px-3.5 text-sm font-medium text-btn-ink no-underline hover:bg-btn-2">
                <ExternalLink className="size-4" aria-hidden />
                打开原文
              </a>
            )}
          </>
        )
      }
    >
      {error && <ErrorNote message={error} />}
      {!m && !error && <Spinner />}
      {m && (
        <div className={cx("space-y-6", loading && "opacity-60 transition-opacity")} aria-busy={loading}>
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
            <div className="mb-2 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
              <h3 id="fix-title" className="text-[14px] font-semibold">
                人工校正
              </h3>
              {nav && (
                <label className="flex items-center gap-1.5 text-[13px] text-ink-2">
                  <input
                    type="checkbox"
                    className="size-3.5 accent-[var(--c-btn)]"
                    checked={autoNext}
                    onChange={(e) => {
                      setAutoNext(e.target.checked);
                      localStorage.setItem(AUTO_NEXT_KEY, e.target.checked ? "1" : "0");
                    }}
                  />
                  改分后自动跳到下一条
                </label>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              {[1, 2, 3, 4, 5].map((s) => (
                <button
                  key={s}
                  type="button"
                  disabled={!current}
                  onClick={() => setScore(s)}
                  aria-pressed={m.manual.score === s}
                  title={`${SCORE_TEXT[s]}（按 ${s}）`}
                  className={cx("num h-9 w-10 rounded-md border text-[15px] font-semibold hover:border-ink-3 disabled:opacity-50", m.manual.score === s ? "border-btn bg-sign-wash" : "border-line")}
                >
                  {s}
                </button>
              ))}
              <Button disabled={!current} onClick={toggleIrrelevant} title="按 X">
                {m.manual.relevant === false ? "取消不相关" : "与本项目无关"}
                <Kbd>X</Kbd>
              </Button>
              {corrected && (
                <Button variant="ghost" onClick={restoreAi} title="按 0">
                  恢复 AI 结论
                  <Kbd>0</Kbd>
                </Button>
              )}
            </div>
            <p className="mt-2 text-[12px] leading-relaxed text-ink-3">
              快捷键：1–5 改分，X 标不相关，0 恢复 AI 结论{nav ? "，↑ ↓ 上一条 / 下一条" : ""}
              {hitCount ? "，← → 在正文命中处之间跳转" : ""}。校正结果会作为示例交给 AI，之后同类内容的打分会更贴近你的口径。
            </p>
            <textarea
              className="field mt-3"
              rows={2}
              placeholder="备注（例如处理进展），失焦自动保存"
              value={note}
              disabled={!current}
              onChange={(e) => setNote(e.target.value)}
              onBlur={() => current && note !== (current.manual.note ?? "") && void apply({ note: note || null }, "备注已保存")}
            />
          </section>

          <TagEditor m={m} disabled={!current} onSaved={() => void refresh()} />

          <section aria-label="基本信息">
            <dl className="grid grid-cols-[6em_1fr] gap-x-3 gap-y-1.5 text-[13px]">
              <Meta label="来源">
                {m.item.siteName || "–"}
                {m.item.siteName && <BlockButton onClick={() => setBlockTarget({ kind: "author", value: m.item.siteName! })} label={`屏蔽来源「${m.item.siteName}」`} />}
              </Meta>
              <Meta label="作者">
                {m.item.author || "–"}
                {m.item.author && m.item.author !== m.item.siteName && <BlockButton onClick={() => setBlockTarget({ kind: "author", value: m.item.author! })} label={`屏蔽作者「${m.item.author}」`} />}
              </Meta>
              <Meta label="平台">{PLATFORM_LABEL[m.item.platform]}</Meta>
              <Meta label="发布时间">{fmtTime(m.item.publishedAt) || "未知"}</Meta>
              <Meta label="入库时间">{fmtTime(m.matchedAt)}</Meta>
              <Meta label="采集渠道">
                {m.item.sourceName}
                {m.query ? (m.via === "page" ? `，景点页「${m.query}」` : `，搜索词「${m.query}」`) : ""}
                {m.via === "rematch" ? "（规则调整后补录）" : ""}
                {m.via === "manual" && m.item.sourceId !== "manual" ? "（手动补录到本项目）" : ""}
              </Meta>
              <Meta label="命中词">
                {m.terms.length ? m.terms.map((t) => (t.length > 48 ? `${t.slice(0, 48)}…` : t)).join("、") : m.via === "manual" ? "手动补录，不按关键词" : m.via === "page" ? "来自本项目的点评页面，不按关键词" : "–"}
              </Meta>
              {m.item.metrics.rating !== undefined && <Meta label="游客打分">{m.item.metrics.rating} 分（满分 5 分）</Meta>}
              <Meta label="传播数据">
                阅读 {fmtNum(m.item.spread.reads)}，互动 {fmtNum(m.item.spread.interactions)}
                <span className="text-ink-3">
                  （点赞 {fmtNum(m.item.spread.likes)}、评论 {fmtNum(m.item.spread.comments)}、转发 {fmtNum(m.item.spread.shares)}、收藏 {fmtNum(m.item.spread.collects)}
                  {m.item.spread.reprints ? `；全网转载 ${m.item.spread.reprints}` : ""}；平台没有的按 0）
                </span>
              </Meta>
              <Meta label="舆情等级">{m.level ? OPINION_LEVEL_TEXT[m.level] : "–（中性或待研判）"}</Meta>
              {m.item.tags.section && <Meta label="版面">{m.item.tags.section}</Meta>}
              {m.item.tags.riskTags.length > 0 && <Meta label="风险子类">{m.item.tags.riskTags.join("、")}</Meta>}
              <Meta label="原文链接">
                {m.item.url ? (
                  <>
                    <a href={m.item.url} target="_blank" rel="noreferrer noopener" className="break-all text-ink-2 underline-offset-2 hover:underline">
                      {m.item.url}
                    </a>
                    {canBlockDomain(m.item.platform) && <BlockButton onClick={() => setBlockTarget({ kind: "domain", url: m.item.url })} label="屏蔽这个网站" text="屏蔽网站" />}
                  </>
                ) : (
                  <span className="text-ink-3">没有链接（手动补录）</span>
                )}
              </Meta>
            </dl>
          </section>

          <section aria-labelledby="content-title">
            <div className="mb-2 flex flex-wrap items-center justify-between gap-x-4 gap-y-1.5">
              <h3 id="content-title" className="text-[14px] font-semibold">
                {m.content ? "正文" : "摘要"}
              </h3>
              {body && body.hits.length > 0 && <HitBar hits={body.hits} current={hit} onStep={goHit} />}
            </div>
            {body?.text ? <HighlightedText text={body.text} hits={body.hits} current={hit} /> : !m.content && m.item.summary ? <div className="prose-zh text-[15px] text-ink">{m.item.summary}</div> : null}
            {!m.content && (
              <p className="mt-2 text-[13px] text-ink-3">
                {m.item.contentStatus === "pending"
                  ? "正文正在抓取。"
                  : m.item.contentStatus === "failed"
                    ? "正文没抓到（网站拦截或页面结构特殊），AI 按标题和摘要研判。"
                    : m.item.contentStatus === "skipped"
                      ? "这类平台的内容就是上面的文字，不另抓正文。"
                      : "没有正文。"}
              </p>
            )}
          </section>

          {m.comments.length > 0 && (
            <section aria-labelledby="comments-title">
              <h3 id="comments-title" className="mb-2 text-[14px] font-semibold">
                热门评论（{m.comments.length}）<span className="ml-2 text-[12px] font-normal text-ink-3">本机采集器从详情页带回，按点赞排序，AI 研判时会参考</span>
              </h3>
              <ol className="list-none space-y-2 p-0">
                {m.comments.map((c, i) => (
                  <li key={i} className="rounded-md bg-sunken px-3 py-2 text-[14px] leading-relaxed">
                    <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">{c.text}</p>
                    <p className="mt-0.5 flex flex-wrap gap-x-3 text-[12px] text-ink-3">
                      {c.likes !== null && <span className="tnum">赞 {fmtNum(c.likes)}</span>}
                      {c.author && <span>{c.author}</span>}
                      {c.ip && <span>{c.ip}</span>}
                    </p>
                  </li>
                ))}
              </ol>
            </section>
          )}

          {m.related.length > 0 && (
            <section aria-labelledby="rel-title">
              <h3 id="rel-title" className="mb-2 text-[14px] font-semibold">
                同一报道的其它转载（{m.related.length}）
              </h3>
              <ul className="list-none space-y-1 p-0 text-[13px]">
                {m.related.map((r) => (
                  <li key={r.id} className="flex gap-2">
                    <span className="w-24 shrink-0 truncate text-ink-3">{r.item.siteName || r.item.sourceName}</span>
                    <OriginLink url={r.item.url} className="truncate text-ink no-underline hover:underline">
                      {r.item.title}
                    </OriginLink>
                  </li>
                ))}
              </ul>
            </section>
          )}
        </div>
      )}
      {m && <BlockDialog target={blockTarget} projectId={m.projectId} projectName={m.projectName} onClose={() => setBlockTarget(null)} onDone={blocked} />}
    </Drawer>
  );
}

function BlockButton({ onClick, label, text = "屏蔽" }: { onClick: () => void; label: string; text?: string }) {
  return (
    <button
      type="button"
      onClick={onClick}
      title={`${label}：加入黑名单，以后不再收录`}
      aria-label={label}
      className="ml-2 inline-flex items-center gap-0.5 rounded px-1 align-[1px] text-[12px] text-ink-3 hover:bg-sunken hover:text-ink"
    >
      <Ban className="size-3" aria-hidden />
      {text}
    </button>
  );
}

/** 焦点在可以打字的地方（备注框、搜索框、下拉框）；勾选框、按钮上不算，快捷键照常可用 */
function isTyping(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  if (!el) return false;
  if (el.isContentEditable || el.tagName === "TEXTAREA" || el.tagName === "SELECT") return true;
  return el.tagName === "INPUT" && !/^(checkbox|radio|button|submit|reset|range|color)$/i.test((el as HTMLInputElement).type);
}

function NavButtons({ nav }: { nav: DrawerNav }) {
  const btn = "grid size-7 place-items-center rounded-md border border-line text-ink-2 transition-colors hover:border-ink-3 hover:text-ink disabled:pointer-events-none disabled:opacity-40";
  return (
    <div className="flex shrink-0 items-center gap-1 text-[13px] text-ink-2">
      {nav.position !== null && (
        <span className="tnum mr-1">
          {nav.position} / {fmtNum(nav.total)}
        </span>
      )}
      <button type="button" className={btn} disabled={!nav.prev} onClick={() => nav.prev?.()} title="上一条（↑）" aria-label="上一条">
        <ChevronUp className="size-4" aria-hidden />
      </button>
      <button type="button" className={btn} disabled={!nav.next} onClick={() => nav.next?.()} title="下一条（↓）" aria-label="下一条">
        <ChevronDown className="size-4" aria-hidden />
      </button>
    </div>
  );
}

function Kbd({ children }: { children: ReactNode }) {
  return <kbd className="ml-1 rounded border border-line-strong px-1 font-sans text-[11px] leading-4 text-ink-3">{children}</kbd>;
}

/* ------------------------------------------------------------------ *
 * 命中词高亮
 * ------------------------------------------------------------------ */

function hitClass(kind: TextHit["kind"], active: boolean): string {
  return cx(
    "rounded-[3px] px-[1px] text-inherit",
    active ? "bg-hl-strong outline-2 outline-offset-1 outline-hl-bar" : kind === "keyword" ? "bg-hl" : "bg-hl-must",
  );
}

/** 一行文字里的命中（标题用） */
function Marked({ text, hits }: { text: string; hits: TextHit[] }) {
  const out: ReactNode[] = [];
  let pos = 0;
  hits.forEach((h, i) => {
    if (h.start > pos) out.push(<Fragment key={`t${i}`}>{text.slice(pos, h.start)}</Fragment>);
    out.push(
      <mark key={`h${i}`} className={hitClass(h.kind, false)}>
        {text.slice(h.start, h.end)}
      </mark>,
    );
    pos = h.end;
  });
  if (pos < text.length) out.push(<Fragment key="end">{text.slice(pos)}</Fragment>);
  return <>{out}</>;
}

type Seg = { text: string; hit?: TextHit; index?: number };
type Para = { segments: Seg[]; mark: TextHit["kind"] | null };

/** 按行分段（正文一行是一段），把命中切进各段；跨行的命中两段各画一截 */
function toParagraphs(text: string, hits: TextHit[]): Para[] {
  const out: Para[] = [];
  let h = 0;
  for (const line of text.matchAll(/[^\n]+/g)) {
    const start = line.index;
    const end = start + line[0].length;
    while (h < hits.length && hits[h]!.end <= start) h += 1;
    if (!line[0].trim()) continue;
    const segments: Seg[] = [];
    let pos = start;
    let mark: Para["mark"] = null;
    while (h < hits.length && hits[h]!.start < end) {
      const hit = hits[h]!;
      const s = Math.max(hit.start, pos);
      const e = Math.min(hit.end, end);
      if (s > pos) segments.push({ text: text.slice(pos, s) });
      if (e > s) {
        segments.push({ text: text.slice(s, e), hit, index: h });
        pos = e;
        mark = hit.kind === "keyword" || mark === "keyword" ? "keyword" : "must";
      }
      if (hit.end > end) break;
      h += 1;
    }
    if (pos < end) segments.push({ text: text.slice(pos, end) });
    out.push({ segments, mark });
  }
  return out;
}

/** 正文：命中词高亮，提到项目的段落左侧有一条竖线，长文章往下扫一眼就能找到 */
function HighlightedText({ text, hits, current }: { text: string; hits: TextHit[]; current: number | null }) {
  const paras = useMemo(() => toParagraphs(text, hits), [text, hits]);
  return (
    <div className="prose-zh space-y-[0.75em] text-[15px] text-ink">
      {paras.map((p, i) => (
        <p
          key={i}
          className={cx(
            "relative",
            p.mark && "before:absolute before:top-[0.35em] before:bottom-[0.35em] before:-left-3 before:w-[3px] before:rounded-full",
            p.mark === "keyword" ? "before:bg-hl-bar" : p.mark === "must" ? "before:bg-line-strong" : "",
          )}
        >
          {p.segments.map((sg, j) =>
            sg.hit ? (
              <mark key={j} data-hit={sg.index} className={hitClass(sg.hit.kind, sg.index === current)}>
                {sg.text}
              </mark>
            ) : (
              <Fragment key={j}>{sg.text}</Fragment>
            ),
          )}
        </p>
      ))}
    </div>
  );
}

/** 命中统计（每个词几处）和「上一处 / 下一处」 */
function HitBar({ hits, current, onStep }: { hits: TextHit[]; current: number | null; onStep: (dir: 1 | -1) => void }) {
  const counts = useMemo(() => {
    const byTerm = new Map<string, { kind: TextHit["kind"]; n: number }>();
    for (const h of hits) {
      const e = byTerm.get(h.term) ?? { kind: h.kind, n: 0 };
      e.n += 1;
      byTerm.set(h.term, e);
    }
    return [...byTerm].sort((a, b) => (a[1].kind === b[1].kind ? b[1].n - a[1].n : a[1].kind === "keyword" ? -1 : 1));
  }, [hits]);
  const btn = "grid size-6 place-items-center rounded border border-line text-ink-2 hover:border-ink-3 hover:text-ink";
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px] text-ink-2">
      <span>
        命中 <b className="tnum font-semibold text-ink">{hits.length}</b> 处
      </span>
      {counts.slice(0, 6).map(([term, { kind, n }]) => (
        <span key={term} className="inline-flex items-center gap-1" title={kind === "keyword" ? "主体词" : "限定词"}>
          <span aria-hidden className={cx("inline-block size-2.5 rounded-[3px]", kind === "keyword" ? "bg-hl-strong" : "border border-line-strong bg-hl-must")} />
          {term}
          <span className="tnum text-ink-3">×{n}</span>
        </span>
      ))}
      <span className="inline-flex items-center gap-1">
        <button type="button" className={btn} onClick={() => onStep(-1)} title="上一处（←）" aria-label="上一处命中">
          <ChevronLeft className="size-3.5" aria-hidden />
        </button>
        <span className="tnum min-w-[3.6em] text-center">
          {current === null ? "–" : current + 1} / {hits.length}
        </span>
        <button type="button" className={btn} onClick={() => onStep(1)} title="下一处（→）" aria-label="下一处命中">
          <ChevronRight className="size-3.5" aria-hidden />
        </button>
      </span>
    </div>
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

/* ------------------------------------------------------------------ *
 * 标注：地市、发布媒体、体裁、重磅（自动标注，可以人工改）
 * ------------------------------------------------------------------ */

function TagEditor({ m, disabled, onSaved }: { m: MentionView; disabled: boolean; onSaved: () => void }) {
  const toast = useToast();
  const mediaNames = useMediaNames();
  const t = m.item.tags;
  const save = async (patch: Record<string, unknown>) => {
    try {
      await api.patch(`/api/items/${m.item.id}/tags`, patch);
      toast("标注已保存");
      onSaved();
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), "error");
    }
  };
  const manual = (k: "region" | "media" | "genre" | "heavy") => t.manual.includes(k);
  const auto = (k: "region" | "media" | "genre") =>
    manual(k) ? (
      <button type="button" className="ml-1 text-[12px] text-ink-3 underline-offset-2 hover:underline" onClick={() => void save({ [k]: "auto" })}>
        恢复自动
      </button>
    ) : (
      <span className="ml-1 text-[12px] text-ink-3">自动</span>
    );
  return (
    <section aria-label="标注" className="rounded-md border border-line px-3 py-2.5">
      <h3 className="mb-2 text-[13px] font-semibold">标注（地市、发布媒体、体裁、重磅）</h3>
      <div className="grid grid-cols-1 gap-2 text-[13px] sm:grid-cols-2">
        <label className="flex items-center gap-2">
          <span className="w-[4.5em] shrink-0 text-ink-3">地市</span>
          <select className="field !h-8 !py-0" disabled={disabled} value={t.region ?? ""} onChange={(e) => void save({ region: e.target.value || null })}>
            <option value="">未涉及西藏</option>
            {REGION_TAGS.map((r) => (
              <option key={r} value={r}>
                {r}
              </option>
            ))}
          </select>
          {auto("region")}
        </label>
        <label className="flex items-center gap-2">
          <span className="w-[4.5em] shrink-0 text-ink-3">发布媒体</span>
          <select className="field !h-8 !py-0" disabled={disabled} value={t.media ?? ""} onChange={(e) => void save({ media: e.target.value || null })}>
            <option value="">不是官方媒体</option>
            {[...new Set([...(t.media ? [t.media] : []), ...mediaNames])].map((n) => (
              <option key={n} value={n}>
                {n}
              </option>
            ))}
          </select>
          {auto("media")}
        </label>
        <label className="flex items-center gap-2">
          <span className="w-[4.5em] shrink-0 text-ink-3">体裁</span>
          <select className="field !h-8 !py-0" disabled={disabled} value={t.genre ?? ""} onChange={(e) => void save({ genre: e.target.value || null })}>
            <option value="">未标注</option>
            {GENRES.map((g) => (
              <option key={g} value={g}>
                {g}
              </option>
            ))}
          </select>
          {auto("genre")}
        </label>
        <label className="flex items-center gap-2">
          <span className="w-[4.5em] shrink-0 text-ink-3">重磅稿件</span>
          <select
            className="field !h-8 !py-0"
            disabled={disabled}
            value={manual("heavy") ? (t.heavy ? "1" : "0") : ""}
            onChange={(e) => void save({ heavy: e.target.value === "" ? null : e.target.value === "1" })}
          >
            <option value="">按规则判断（目前：{t.heavy ? "是" : "否"}）</option>
            <option value="1">是</option>
            <option value="0">否</option>
          </select>
        </label>
      </div>
      {t.mediaLevel && <p className="mt-1.5 text-[12px] text-ink-3">{MEDIA_LEVEL_TEXT[t.mediaLevel]}</p>}
    </section>
  );
}
