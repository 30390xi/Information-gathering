/**
 * 作者 / 域名黑名单：编辑框（系统设置里的全局黑名单、项目设置里的项目黑名单共用），
 * 以及舆情详情里「屏蔽这个作者 / 网站」的对话框。两处都会先查一下已收录的舆情里有多少条来自这里，
 * 可以顺手移到回收站（可恢复）。
 */
import { useEffect, useState } from "react";
import { Trash2 } from "lucide-react";
import type { BlockedMatches, Blocklist, Platform } from "../../../shared/types.ts";
import { api } from "../lib/api.ts";
import { useDebounced } from "../lib/hooks.ts";
import { fmtNum, hostOf } from "../lib/format.ts";
import { Button, Dialog, Field, OriginLink, TagInput, useToast } from "../ui.tsx";

/** 查哪里：all = 全部项目，数字 = 某个项目，null = 不查（例如还没保存的新项目） */
type MatchScope = "all" | number | null;

/** 已收录（未删除）的舆情里来自这些作者 / 网站的条数和几个例子 */
function useBlockedMatches(list: Blocklist, scope: MatchScope) {
  const now = JSON.stringify([list.authors, list.domains, scope]);
  const key = useDebounced(now, 500);
  const [nonce, setNonce] = useState(0);
  const [state, setState] = useState<{ key: string; data: BlockedMatches | null; error: string | null }>({ key: "", data: null, error: null });
  useEffect(() => {
    const [authors, domains, sc] = JSON.parse(key) as [string[], string[], MatchScope];
    if (sc === null || (!authors.length && !domains.length)) {
      setState({ key, data: null, error: null });
      return;
    }
    let cancelled = false;
    api.post<BlockedMatches>("/api/blocklist/matches", { authors, domains, projectId: sc === "all" ? null : sc }).then(
      (data) => {
        if (!cancelled) setState({ key, data, error: null });
      },
      (err: unknown) => {
        if (!cancelled) setState({ key, data: null, error: err instanceof Error ? err.message : String(err) });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [key, nonce]);
  // 名单或范围刚改、新的统计还没回来时不显示旧数字（免得「只在本项目」旁边还是全部项目的条数）
  const fresh = state.key === now;
  return { data: fresh ? state.data : null, error: fresh ? state.error : null, loading: !fresh, recheck: () => setNonce((n) => n + 1) };
}

export function BlocklistEditor({ value, onChange, scope }: { value: Blocklist; onChange: (v: Blocklist) => void; scope: MatchScope }) {
  const toast = useToast();
  const matches = useBlockedMatches(value, scope);
  const [confirm, setConfirm] = useState(false);
  const [purging, setPurging] = useState(false);
  const count = matches.data?.count ?? 0;
  const purge = async () => {
    setPurging(true);
    try {
      const r = await api.post<{ changed: number }>("/api/blocklist/purge", { ...value, projectId: scope === "all" ? null : scope });
      toast(`已把 ${r.changed} 条移到回收站`);
      matches.recheck();
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setPurging(false);
      setConfirm(false);
    }
  };
  return (
    <div className="space-y-4">
      <Field
        group
        label="作者 / 账号"
        hint="和内容的作者、来源名称比较，整个名字一样才算（繁简、大小写、开头的 @ 都不影响）。* 代表任意几个字，例如「*旅行社」拦掉所有以「旅行社」结尾的账号。"
      >
        <TagInput label="屏蔽的作者" value={value.authors} max={500} onChange={(authors) => onChange({ ...value, authors })} placeholder="例如：某某旅行社、*旅游攻略" />
      </Field>
      <Field
        group
        label="网站域名"
        hint="拦掉这个网站和它的全部子域名（spam.com 也拦 m.spam.com）；带路径只拦某个栏目或账号主页，例如 weibo.com/1234567。可以直接粘贴网址。"
      >
        <TagInput label="屏蔽的域名" value={value.domains} max={500} onChange={(domains) => onChange({ ...value, domains })} placeholder="例如：spam.com、weibo.com/1234567" />
      </Field>
      {matches.error && <p className="text-[13px] text-high">{matches.error}</p>}
      {matches.data && count > 0 && (
        <div className="rounded-md border border-line bg-sunken px-3.5 py-3 text-[13px]">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p>
              已收录的舆情里有 <b className="num font-semibold">{fmtNum(count)}</b> 条来自这些作者 / 网站{scope === "all" ? "（全部项目）" : ""}。
            </p>
            <Button size="sm" variant="danger" icon={<Trash2 className="size-3.5" aria-hidden />} onClick={() => setConfirm(true)}>
              移到回收站
            </Button>
          </div>
          <ul className="mt-2 list-none space-y-1 p-0 text-ink-2">
            {matches.data.samples.slice(0, 4).map((s) => (
              <li key={s.id} className="truncate">
                <span className="text-ink-3">
                  {s.projectName} · {s.who || hostOf(s.url)}：
                </span>
                <OriginLink url={s.url} className="text-ink-2 no-underline hover:underline">
                  {s.title}
                </OriginLink>
              </li>
            ))}
          </ul>
        </div>
      )}
      {matches.data && count === 0 && <p className="text-[13px] text-ink-3">已收录的舆情里没有来自这些作者 / 网站的。</p>}
      <Dialog
        open={confirm}
        onClose={() => setConfirm(false)}
        title={`把 ${fmtNum(count)} 条舆情移到回收站？`}
        footer={
          <>
            <Button variant="ghost" onClick={() => setConfirm(false)}>
              取消
            </Button>
            <Button variant="danger" busy={purging} onClick={() => void purge()}>
              移到回收站
            </Button>
          </>
        }
      >
        <p className="text-ink-2">这些舆情不再出现在看板和统计里，还没研判的也不会再送 AI。在「采集结果」里状态选「回收站」可以看到和恢复。</p>
      </Dialog>
    </div>
  );
}

/** 微博、抖音、小红书、视频、点评、投诉平台上的内容只能按作者屏蔽：屏蔽域名会把整个平台拦掉 */
export function canBlockDomain(platform: Platform): boolean {
  return platform === "news" || platform === "web" || platform === "forum" || platform === "other";
}

export type BlockTarget = { kind: "author"; value: string } | { kind: "domain"; url: string };

/** 「m.news.spam.com」→ 可以改成「news.spam.com」「spam.com」（不建议到 com.cn 这一级） */
function parentDomains(host: string): string[] {
  const parts = host.split(".");
  const out: string[] = [];
  for (let i = 1; i < parts.length - 1; i += 1) {
    const d = parts.slice(i).join(".");
    if (!/^(com|net|org|gov|edu|ac)\.[a-z]{2}$/.test(d)) out.push(d);
  }
  return out;
}

export function BlockDialog({
  target,
  projectId,
  projectName,
  onClose,
  onDone,
}: {
  target: BlockTarget | null;
  projectId: number;
  projectName: string;
  onClose: () => void;
  onDone: (r: { purged: number }) => void;
}) {
  const toast = useToast();
  const [scope, setScope] = useState<"global" | "project">("global");
  const [domain, setDomain] = useState("");
  const [purge, setPurge] = useState(true);
  const [busy, setBusy] = useState(false);
  const host = target?.kind === "domain" ? hostOf(target.url) : "";
  useEffect(() => {
    if (!target) return;
    setScope("global");
    setPurge(true);
    setDomain(target.kind === "domain" ? hostOf(target.url) : "");
  }, [target]);
  const entry: Blocklist = target?.kind === "author" ? { authors: [target.value], domains: [] } : { authors: [], domains: domain.trim() ? [domain.trim()] : [] };
  const matches = useBlockedMatches(entry, target ? (scope === "global" ? "all" : projectId) : null);
  const count = matches.data?.count ?? 0;

  const submit = async () => {
    if (!target) return;
    setBusy(true);
    try {
      const r = await api.post<{ ok: boolean; purged: number }>("/api/blocklist/add", {
        scope,
        projectId,
        author: target.kind === "author" ? target.value : undefined,
        domain: target.kind === "domain" ? domain.trim() : undefined,
        purge: purge && count > 0,
      });
      toast(r.purged ? `已屏蔽，已收录的 ${r.purged} 条移到了回收站` : "已屏蔽，以后不再收录");
      onDone(r);
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open={target !== null}
      onClose={onClose}
      title={target?.kind === "author" ? `屏蔽作者「${target.value}」` : "屏蔽网站"}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            取消
          </Button>
          <Button variant="primary" busy={busy} disabled={matches.loading || Boolean(matches.error) || (target?.kind === "domain" && !domain.trim())} onClick={() => void submit()}>
            屏蔽
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        {target?.kind === "domain" && (
          <Field label="域名" hint="会拦掉这个网站和它的全部子域名；也可以写成带路径的形式，只拦某个栏目。">
            <input className="field" value={domain} onChange={(e) => setDomain(e.target.value)} />
            {parentDomains(host).length > 0 && (
              <span className="mt-1.5 flex flex-wrap items-center gap-1.5 text-[12px] text-ink-3">
                范围大一些：
                {parentDomains(host).map((d) => (
                  <button key={d} type="button" onClick={() => setDomain(d)} className="rounded border border-line px-1.5 py-0.5 text-ink-2 hover:border-ink-3 hover:text-ink">
                    {d}
                  </button>
                ))}
              </span>
            )}
          </Field>
        )}
        <fieldset className="space-y-2 border-0 p-0">
          <legend className="mb-1.5 text-[13px] font-medium">屏蔽范围</legend>
          <label className="flex items-start gap-2 text-[14px]">
            <input type="radio" name="block-scope" className="mt-1 accent-[var(--c-btn)]" checked={scope === "global"} onChange={() => setScope("global")} />
            <span>
              所有项目
              <span className="block text-[13px] text-ink-3">加入全局黑名单：以后采集到直接丢弃，不入库、不送 AI</span>
            </span>
          </label>
          <label className="flex items-start gap-2 text-[14px]">
            <input type="radio" name="block-scope" className="mt-1 accent-[var(--c-btn)]" checked={scope === "project"} onChange={() => setScope("project")} />
            <span>
              只在「{projectName}」
              <span className="block text-[13px] text-ink-3">加入项目黑名单：内容照常入库，只是不收进这个项目</span>
            </span>
          </label>
        </fieldset>
        <div className="rounded-md bg-sunken px-3.5 py-3 text-[13px]">
          {matches.error ? (
            <span className="text-high">{matches.error}</span>
          ) : !matches.data ? (
            <span className="text-ink-3">正在统计已收录的…</span>
          ) : count > 0 ? (
            <label className="flex items-start gap-2">
              <input type="checkbox" className="mt-0.5 accent-[var(--c-btn)]" checked={purge} onChange={(e) => setPurge(e.target.checked)} />
              <span>
                同时把已收录的 <b className="num font-semibold">{fmtNum(count)}</b> 条{scope === "global" ? "（全部项目）" : ""}移到回收站（可以恢复）
              </span>
            </label>
          ) : (
            <span className="text-ink-3">已收录的舆情里没有来自这里的。</span>
          )}
        </div>
      </div>
    </Dialog>
  );
}
