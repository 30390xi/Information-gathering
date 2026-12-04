import { useCallback, useEffect, useState } from "react";
import { Check, EyeOff, Loader2, RotateCcw, ThumbsDown, Inbox } from "lucide-react";
import { t } from "../lib/i18n.ts";
import { radarFetch, relativeTime, type InboxHit } from "./api.ts";
import { Badge, Button, Empty, Highlight } from "./ui.tsx";

export type HitFilter = "new" | "all" | "suppressed" | "dismissed";

type Page = { hits: InboxHit[]; nextBefore: number | null };

function AiBadge({ hit }: { hit: InboxHit }) {
  const { status, score, reason } = hit.ai;
  if (status === "pending") return <Badge tone="neutral"><Loader2 size={10} className="animate-spin" />{t("AI 判定中")}</Badge>;
  if (status === "relevant") return <Badge tone="good" title={reason ?? ""}>{t("AI {n} 分", { n: score ?? 0 })}</Badge>;
  if (status === "irrelevant") return <Badge tone="bad" title={reason ?? ""}>{t("AI 判不相关 · {n}", { n: score ?? 0 })}</Badge>;
  if (status === "failed") return <Badge tone="warn" title={reason ?? ""}>{t("AI 未判定")}</Badge>;
  return null;
}

function NotifyBadge({ hit }: { hit: InboxHit }) {
  const s = hit.notify.status;
  if (s === "sent") return <Badge tone="accent" title={hit.notify.notifiedAt ?? ""}>{t("已推送")}</Badge>;
  if (s === "pending" || s === "waiting") return <Badge tone="neutral">{t("待推送")}</Badge>;
  if (s === "failed") return <Badge tone="bad" title={hit.notify.error ?? ""}>{t("推送失败")}</Badge>;
  return null;
}

const VIA_LABEL: Record<string, string> = { search: "主动搜索", backfill: "历史回填", rematch: "复核命中" };

export function HitList({ base, monitorId, filter, refreshKey, showMonitor, onChanged }: {
  base: string;
  monitorId: number | null;
  filter: HitFilter;
  refreshKey: number;
  showMonitor: boolean;
  onChanged: () => void;
}) {
  const [page, setPage] = useState<Page | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const url = monitorId ? `${base}/monitors/${monitorId}/hits?state=${filter}` : `${base}/hits?state=${filter}`;

  const load = useCallback(async (before: number | null) => {
    setLoading(true);
    try {
      const data = await radarFetch<Page>(`${url}&limit=30${before ? `&before=${before}` : ""}`, { cache: "no-store" });
      setPage((p) => (before && p ? { hits: [...p.hits, ...data.hits], nextBefore: data.nextBefore } : data));
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [url]);

  useEffect(() => {
    void load(null);
  }, [load, refreshKey]);

  const patch = async (hit: InboxHit, state: "new" | "read" | "dismissed") => {
    const leaves = (filter === "new" && state !== "new") || (filter === "all" && state === "dismissed") || ((filter === "dismissed" || filter === "suppressed") && state !== "dismissed");
    setPage((p) => p && { ...p, hits: leaves ? p.hits.filter((h) => h.id !== hit.id) : p.hits.map((h) => (h.id === hit.id ? { ...h, state } : h)) });
    try {
      await radarFetch(`${base}/hits/${hit.id}`, { method: "PATCH", json: { state } });
      onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      void load(null);
    }
  };

  if (!page && loading) return <p className="flex items-center gap-1.5 px-5 py-8 text-[12px] text-ink-500"><Loader2 size={13} className="animate-spin" /> {t("加载中…")}</p>;
  if (error && !page) return <p className="px-5 py-8 text-[12px] text-alert">{error}</p>;
  if (!page?.hits.length) {
    return (
      <Empty icon={<Inbox size={28} />} title={filter === "new" ? t("没有未读命中") : t("还没有命中")}>
        {filter === "new" ? t("新内容命中规则后会出现在这里。") : filter === "suppressed" ? t("被 AI 判定为不相关的内容会折叠在这里。") : filter === "dismissed" ? t("你标记为不相关的内容会出现在这里，它们也会作为 AI 判定的反例。") : t("可以点「立即搜索」触发主动搜索，或在编辑里回填历史内容。")}
      </Empty>
    );
  }

  return (
    <div>
      <ul className="divide-y divide-ink-100">
        {page.hits.map((hit) => {
          const unread = hit.state === "new";
          return (
            <li key={hit.id} className="group flex gap-3 px-5 py-3 transition-colors hover:bg-surface-hover">
              <span className={`mt-1.5 size-1.5 shrink-0 rounded-full ${unread ? "bg-accent" : "bg-transparent"}`} aria-label={unread ? t("未读") : undefined} />
              <div className="min-w-0 flex-1">
                <a
                  href={hit.item.url}
                  target="_blank"
                  rel="noreferrer noopener"
                  onClick={() => { if (unread) void patch(hit, "read"); }}
                  className={`text-[14px] leading-snug transition-colors hover:text-accent ${unread ? "font-medium text-ink-950" : "text-ink-700"}`}
                >
                  <Highlight text={hit.item.title} ranges={hit.item.titleRanges} />
                </a>
                {hit.item.snippet ? (
                  <p className="mt-1 line-clamp-2 text-[12px] leading-relaxed text-ink-500">
                    <Highlight text={hit.item.snippet} ranges={hit.item.snippetRanges} />
                  </p>
                ) : null}
                <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-[11px] text-ink-500">
                  {showMonitor ? <Badge tone="accent">{hit.monitorName}</Badge> : null}
                  <span className="text-ink-600">{hit.item.sourceName}</span>
                  <span aria-hidden>·</span>
                  <time dateTime={hit.item.publishedAt ?? hit.matchedAt} title={hit.item.publishedAt ?? hit.matchedAt}>
                    {relativeTime(hit.item.publishedAt ?? hit.item.seenAt ?? hit.matchedAt)}
                  </time>
                  {hit.terms.slice(0, 4).map((term) => (
                    <span key={term} className="rounded bg-code-subtle px-1 text-code">{term}</span>
                  ))}
                  {VIA_LABEL[hit.via] ? <Badge>{t(VIA_LABEL[hit.via]!)}</Badge> : null}
                  {hit.dupCount ? <Badge title={t("同一事件的其他来源报道已折叠")}>{t("+{n} 个来源", { n: hit.dupCount })}</Badge> : null}
                  <AiBadge hit={hit} />
                  <NotifyBadge hit={hit} />
                </div>
                {hit.ai.reason && (hit.ai.status === "relevant" || hit.ai.status === "irrelevant") ? (
                  <p className="mt-1 text-[11px] text-ink-500">{t("AI：{reason}", { reason: hit.ai.reason })}</p>
                ) : null}
              </div>
              <div className="flex shrink-0 items-start gap-0.5 opacity-100 sm:opacity-0 sm:transition-opacity sm:group-hover:opacity-100 sm:focus-within:opacity-100">
                {hit.state === "dismissed" || hit.state === "suppressed" ? (
                  <Button size="sm" variant="ghost" title={t("恢复为未读")} aria-label={t("恢复为未读")} onClick={() => void patch(hit, "new")}><RotateCcw size={13} /></Button>
                ) : (
                  <>
                    <Button size="sm" variant="ghost" title={unread ? t("标为已读") : t("标为未读")} aria-label={unread ? t("标为已读") : t("标为未读")} onClick={() => void patch(hit, unread ? "read" : "new")}>
                      {unread ? <Check size={13} /> : <EyeOff size={13} />}
                    </Button>
                    <Button size="sm" variant="ghost" title={t("不相关（作为 AI 反例）")} aria-label={t("不相关")} onClick={() => void patch(hit, "dismissed")}><ThumbsDown size={13} /></Button>
                  </>
                )}
              </div>
            </li>
          );
        })}
      </ul>
      {page.nextBefore ? (
        <div className="flex justify-center py-4">
          <Button onClick={() => void load(page.nextBefore)} disabled={loading}>{loading ? <Loader2 size={13} className="animate-spin" /> : null}{t("加载更多")}</Button>
        </div>
      ) : null}
      {error ? <p className="px-5 pb-4 text-[12px] text-alert">{error}</p> : null}
    </div>
  );
}
