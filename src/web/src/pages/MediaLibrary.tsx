/**
 * 官方媒体库（西藏专项设置）：一家媒体一行，点开后在表格里逐行管理这家媒体的账号和名称（平台、账号名、微博 uid），
 * 以及网站域名。存储格式见 lib/mediaAccounts.ts。
 */
import { useState, type ClipboardEvent } from "react";
import { ChevronRight, ChevronsDownUp, ChevronsUpDown, Plus, RotateCcw, Trash2 } from "lucide-react";
import type { MediaEntry, MediaLevel, Platform } from "../../../shared/types.ts";
import { MEDIA_LEVEL_TEXT, PLATFORM_LABEL, PLATFORMS } from "../../../shared/types.ts";
import { ACCOUNT_NAME_MAX, MEDIA_NAME_MAX, duplicateOf, mediaProblems, namesOf, namesSig, newRow, parsePastedAccounts, rowsOf, type AccountRow, type MediaNames, type MediaProblem } from "../lib/mediaAccounts.ts";
import { Button, Field, TagInput, Toggle, cx } from "../ui.tsx";
import { DouyinUidInput, KuaishouUidInput, WeiboUidInput } from "./WeiboAccounts.tsx";

const LEVELS = Object.keys(MEDIA_LEVEL_TEXT) as MediaLevel[];
const COLS = 7;

let keySeq = 0;

export function MediaLibrary({ media, onChange, defaults }: { media: MediaEntry[]; onChange: (m: MediaEntry[]) => void; defaults: MediaEntry[] }) {
  // 每家媒体一个稳定的 key：删掉上面一家时，下面展开着的表格不串位；整体换掉、条数变了（恢复默认、保存后被清理）时重新生成
  const [keys, setKeys] = useState(() => media.map(() => ++keySeq));
  const [open, setOpen] = useState<ReadonlySet<number>>(() => new Set());
  const [focusKey, setFocusKey] = useState<number | null>(null);
  let ks = keys;
  if (ks.length !== media.length) {
    ks = media.map(() => ++keySeq);
    setKeys(ks);
  }
  const problems = mediaProblems(media);
  const set = (i: number, patch: Partial<MediaEntry>) => onChange(media.map((m, k) => (k === i ? { ...m, ...patch } : m)));
  const toggle = (key: number) =>
    setOpen((cur) => {
      const next = new Set(cur);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  const remove = (i: number) => {
    setKeys(ks.filter((_, k) => k !== i));
    onChange(media.filter((_, k) => k !== i));
  };
  const add = () => {
    const key = ++keySeq;
    setKeys([...ks, key]);
    setOpen((cur) => new Set(cur).add(key));
    setFocusKey(key);
    onChange([...media, { name: "", level: "other", aliases: [], domains: [], accounts: [], enabled: true }]);
  };
  const allOpen = ks.length > 0 && ks.every((k) => open.has(k));
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
        <div className="max-w-[62em] space-y-1 text-[14px] text-ink-2">
          <p>识别「发布媒体」：原文链接的域名属于某家媒体，或作者 / 账号名、来源名称和某个名称一致（或以它开头，3 个字以上）。专报按这里的媒体统计；需求点名的六家默认在最前面。</p>
          <p>
            点开一家媒体，在表格里一行一个账号：「平台」标明是哪个平台的账号（识别时不区分平台），网站名、来源名选「不限平台」；微博账号填上 uid（主页地址 weibo.com/u/ 后面那串数字，也可以直接粘贴主页链接）才能按账号补采历史。
          </p>
        </div>
        <Button size="sm" variant="ghost" icon={allOpen ? <ChevronsDownUp className="size-3.5" aria-hidden /> : <ChevronsUpDown className="size-3.5" aria-hidden />} onClick={() => setOpen(allOpen ? new Set() : new Set(ks))}>
          {allOpen ? "全部收起" : "全部展开"}
        </Button>
      </div>
      <div className="overflow-x-auto rounded-md border border-line">
        <table className="w-full min-w-[880px] text-[14px]">
          <thead className="bg-sunken text-left text-[13px] text-ink-2">
            <tr>
              <th className="w-9 py-2 pl-2">
                <span className="sr-only">展开</span>
              </th>
              <th className="py-2 pr-3 font-medium">媒体名称</th>
              <th className="w-36 py-2 pr-3 font-medium">类型</th>
              <th className="py-2 pr-3 font-medium">账号 / 名称</th>
              <th className="py-2 pr-3 font-medium">网站域名</th>
              <th className="w-14 py-2 pr-3 font-medium">启用</th>
              <th className="w-12 py-2 pr-2">
                <span className="sr-only">删除</span>
              </th>
            </tr>
          </thead>
          <tbody className="divide-y divide-line">
            {media.map((m, i) => {
              const key = ks[i]!;
              return (
                <MediaRow
                  key={key}
                  m={m}
                  open={open.has(key)}
                  autoFocus={key === focusKey}
                  problems={problems.filter((p) => p.index === i)}
                  onToggle={() => toggle(key)}
                  onChange={(patch) => set(i, patch)}
                  onRemove={() => remove(i)}
                />
              );
            })}
            {!media.length && (
              <tr>
                <td colSpan={COLS} className="px-4 py-4 text-ink-2">
                  媒体库是空的：点「添加媒体」，或「恢复默认」用内置的媒体库。
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      <div className="flex gap-2">
        <Button size="sm" icon={<Plus className="size-3.5" aria-hidden />} onClick={add}>
          添加媒体
        </Button>
        <Button size="sm" variant="ghost" icon={<RotateCcw className="size-3.5" aria-hidden />} onClick={() => confirm("恢复为默认媒体库？自己加的媒体和修改会丢失。") && onChange(defaults)}>
          恢复默认
        </Button>
      </div>
    </div>
  );
}

function MediaRow({
  m,
  open,
  autoFocus,
  problems,
  onToggle,
  onChange,
  onRemove,
}: {
  m: MediaEntry;
  open: boolean;
  autoFocus: boolean;
  problems: MediaProblem[];
  onToggle: () => void;
  onChange: (patch: Partial<MediaEntry>) => void;
  onRemove: () => void;
}) {
  const label = m.name.trim() || "新媒体";
  const count = m.aliases.length + m.accounts.length;
  const weibo = m.accounts.filter((a) => a.platform === "weibo");
  const noUid = weibo.filter((a) => !a.uid).length;
  const shown = problems.filter((p) => p.kind !== "empty");
  return (
    <>
      <tr className={cx(!m.enabled && "text-ink-3")}>
        <td className="py-2 pl-2">
          <button
            type="button"
            aria-expanded={open}
            aria-label={`${open ? "收起" : "展开"}「${label}」的账号和域名`}
            onClick={onToggle}
            className="rounded p-1 text-ink-3 hover:bg-sunken hover:text-ink"
          >
            <ChevronRight className={cx("size-4 transition-transform", open && "rotate-90")} aria-hidden />
          </button>
        </td>
        <td className="py-2 pr-3">
          <input
            className="field !h-8 !py-0 font-medium"
            maxLength={MEDIA_NAME_MAX}
            value={m.name}
            placeholder="媒体名称"
            aria-label="媒体名称"
            aria-invalid={problems.some((p) => p.kind === "empty" || p.kind === "duplicate") || undefined}
            autoFocus={autoFocus}
            onChange={(e) => onChange({ name: e.target.value })}
          />
          {shown.map((p) => (
            <span key={p.text} className="mt-1 block text-[12px] text-high">
              {p.text}
            </span>
          ))}
        </td>
        <td className="py-2 pr-3">
          <select className="field !h-8 !py-0" value={m.level} aria-label={`「${label}」的类型`} onChange={(e) => onChange({ level: e.target.value as MediaLevel })}>
            {LEVELS.map((l) => (
              <option key={l} value={l}>
                {MEDIA_LEVEL_TEXT[l]}
              </option>
            ))}
          </select>
        </td>
        <td className="py-2 pr-3 text-[13px]">
          <button type="button" aria-expanded={open} onClick={onToggle} className="text-left underline-offset-2 hover:underline">
            {count ? `${count} 个` : "还没有"}
            {weibo.length > 0 && (
              <span className="text-ink-3">
                {" "}
                · 微博 {weibo.length} 个{noUid ? `，${noUid} 个没填 uid` : ""}
              </span>
            )}
          </button>
        </td>
        <td className="py-2 pr-3 text-[13px] text-ink-2">{m.domains.length ? `${m.domains[0]}${m.domains.length > 1 ? ` 等 ${m.domains.length} 个` : ""}` : "—"}</td>
        <td className="py-2 pr-3">
          <Toggle checked={m.enabled} onChange={(v) => onChange({ enabled: v })} label={`启用「${label}」`} />
        </td>
        <td className="py-2 pr-2 text-right">
          <Button size="sm" variant="ghost" icon={<Trash2 className="size-3.5" aria-hidden />} aria-label={`删除「${label}」`} onClick={onRemove} />
        </td>
      </tr>
      {open && (
        <tr>
          <td colSpan={COLS} className="bg-sunken/40 px-4 pt-3 pb-4">
            <AccountsTable media={m} label={label} onChange={onChange} />
            <Field label="网站域名" group hint="官网、客户端、数字报的域名，回车添加；原文链接属于这些域名（含子域名）就认作这家媒体" className="mt-4">
              <TagInput label={`「${label}」的网站域名`} value={m.domains} onChange={(domains) => onChange({ domains })} placeholder="例如 people.com.cn" max={30} />
            </Field>
          </td>
        </tr>
      )}
    </>
  );
}

/**
 * 一家媒体的账号表。表格行放在组件自己的状态里：改「平台」时这一行原地不动（存储时不限平台的名称和平台账号分两处存），
 * 只在外面换了数据（保存后被清理、恢复默认）时按新数据重排。
 */
export function AccountsTable({ media, label, onChange }: { media: MediaNames; label: string; onChange: (v: MediaNames) => void }) {
  const sig = namesSig(media);
  const [state, setState] = useState(() => ({ sig, rows: rowsOf(media) }));
  const [focusId, setFocusId] = useState<number | null>(null);
  let rows = state.rows;
  if (state.sig !== sig) {
    rows = rowsOf(media);
    setState({ sig, rows });
  }
  const commit = (next: AccountRow[]) => {
    const v = namesOf(next);
    setState({ sig: namesSig(v), rows: next });
    onChange(v);
  };
  const patch = (id: number, p: Partial<AccountRow>) => commit(rows.map((r) => (r.id === id ? { ...r, ...p } : r)));
  const add = () => {
    const r = newRow();
    setFocusId(r.id);
    commit([...rows, r]);
  };
  // 从 Excel 复制的多行、多列：拆成多行，粘贴在空行上就替换这一行，否则插在这一行后面
  const paste = (r: AccountRow, e: ClipboardEvent<HTMLInputElement>) => {
    const text = e.clipboardData.getData("text");
    if (!/[\t\n]/.test(text.trim())) return;
    const parsed = parsePastedAccounts(text, r.platform);
    if (!parsed.length) return;
    e.preventDefault();
    const i = rows.findIndex((x) => x.id === r.id);
    const blank = !r.name.trim() && !r.uid;
    // 替换空行时第一行沿用它的 id，输入框不重建，光标还在原处
    if (blank) parsed[0] = { ...parsed[0]!, id: r.id };
    commit([...rows.slice(0, blank ? i : i + 1), ...parsed, ...rows.slice(i + 1)]);
  };
  const dup = duplicateOf(rows);
  return (
    <div role="group" aria-label={`「${label}」的账号`}>
      <p className="mb-1.5 text-[13px] font-medium text-ink">账号 / 名称</p>
      {rows.length ? (
        <table className="w-full text-[13px]">
          <thead className="text-left text-[12px] text-ink-3">
            <tr>
              <th className="w-10 pr-2 pb-1 font-normal">#</th>
              <th className="w-36 pr-2 pb-1 font-normal">平台</th>
              <th className="pr-2 pb-1 font-normal">账号名 / 来源名</th>
              <th className="w-64 pr-2 pb-1 font-normal">账号 ID（微博 / 抖音 / 快手）</th>
              <th className="w-10 pb-1">
                <span className="sr-only">删除</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r, i) => {
              const n = i + 1;
              return (
                <tr key={r.id} className="align-top">
                  <td className="tnum pt-2.5 pr-2 text-ink-3">{n}</td>
                  <td className="py-1 pr-2">
                    <select className="field !h-8 !py-0" aria-label={`第 ${n} 行的平台`} value={r.platform} onChange={(e) => patch(r.id, { platform: e.target.value as Platform | "" })}>
                      <option value="">不限平台</option>
                      {PLATFORMS.map((p) => (
                        <option key={p} value={p}>
                          {PLATFORM_LABEL[p]}
                        </option>
                      ))}
                    </select>
                  </td>
                  <td className="py-1 pr-2">
                    <input
                      className="field !h-8 !py-0"
                      maxLength={ACCOUNT_NAME_MAX}
                      value={r.name}
                      aria-label={`第 ${n} 行的账号名`}
                      placeholder={r.platform ? "账号名" : "网站名、来源名"}
                      autoFocus={r.id === focusId}
                      onChange={(e) => patch(r.id, { name: e.target.value })}
                      onPaste={(e) => paste(r, e)}
                    />
                    {dup[i] ? <span className="mt-0.5 block text-[12px] text-mid">和第 {dup[i]} 行重复，保存时只留一个</span> : null}
                    {(r.platform === "weibo" || r.platform === "douyin" || r.platform === "kuaishou") && r.uid && !r.name.trim() ? <span className="mt-0.5 block text-[12px] text-high">请填写账号名</span> : null}
                  </td>
                  <td className="py-1 pr-2">
                    {r.platform === "weibo" ? (
                      <WeiboUidInput value={r.uid} label={`第 ${n} 行的微博 uid`} onChange={(uid) => patch(r.id, { uid })} />
                    ) : r.platform === "douyin" ? (
                      <DouyinUidInput value={r.uid} label={`第 ${n} 行的抖音 sec_uid`} onChange={(uid) => patch(r.id, { uid })} />
                    ) : r.platform === "kuaishou" ? (
                      <KuaishouUidInput value={r.uid} label={`第 ${n} 行的快手 eid`} onChange={(uid) => patch(r.id, { uid })} />
                    ) : (
                      <span className="block pt-1.5 text-ink-3" title="微博填 uid、抖音填 sec_uid、快手填 eid，其余平台无需填写">
                        —
                      </span>
                    )}
                  </td>
                  <td className="py-1 text-right">
                    <Button size="sm" variant="ghost" icon={<Trash2 className="size-3.5" aria-hidden />} aria-label={`删除第 ${n} 行`} onClick={() => commit(rows.filter((x) => x.id !== r.id))} />
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      ) : (
        <p className="text-[13px] text-ink-3">还没有账号。</p>
      )}
      <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1">
        <Button size="sm" icon={<Plus className="size-3.5" aria-hidden />} onClick={add}>
          添加账号
        </Button>
        <span className="text-[12px] text-ink-3">可以从 Excel 复制「平台、账号名、uid」几列，粘贴到账号名格子里一次加多行；没有平台那一列的，按粘贴所在行的平台算。</span>
      </div>
    </div>
  );
}
