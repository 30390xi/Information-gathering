/**
 * 微博账号的表格输入：uid 输入框（官方媒体库的账号表也用），微博账号信息源的「其它账号」表。
 */
import { useId, useState, type ClipboardEvent } from "react";
import { ExternalLink, Plus, Trash2 } from "lucide-react";
import { douyinSecUidOf, kuaishouEidOf, weiboUidOf } from "../../../shared/types.ts";
import { ACCOUNT_NAME_MAX, duplicateUidOf, newWeiboRow, parsePastedWeibo, weiboAccountsOfRows, weiboRowsOf, type WeiboAccount, type WeiboRow } from "../lib/mediaAccounts.ts";
import { Button } from "../ui.tsx";

/** 微博 uid 输入框：可以直接粘贴主页链接（自动取出 uid），看不出 uid 时提示、原值不变；填了 uid 的旁边有链接打开主页核对 */
export function WeiboUidInput({ value, onChange, label }: { value: string; onChange: (uid: string) => void; label: string }) {
  const [note, setNote] = useState("");
  const noteId = useId();
  return (
    <>
      <div className="flex items-center gap-1">
        <input
          className="field tnum !h-8 !py-0"
          value={value}
          aria-label={label}
          aria-describedby={note ? noteId : undefined}
          placeholder="uid 或主页链接"
          onChange={(e) => {
            const text = e.target.value;
            const uid = weiboUidOf(text);
            if (text.trim() && !uid) {
              setNote("看不出 uid：要填 weibo.com/u/ 后面那串数字，或带这串数字的主页链接（个性域名的链接里没有 uid）");
              return;
            }
            setNote("");
            onChange(uid);
          }}
        />
        {value ? (
          <a href={`https://weibo.com/u/${value}`} target="_blank" rel="noreferrer noopener" title="打开微博主页核对" aria-label={`打开${label}对应的微博主页`} className="shrink-0 rounded p-1.5 text-ink-3 hover:bg-sunken hover:text-ink">
            <ExternalLink className="size-3.5" aria-hidden />
          </a>
        ) : null}
      </div>
      {note && (
        <span id={noteId} className="mt-0.5 block text-[12px] text-high">
          {note}
        </span>
      )}
    </>
  );
}

/** 抖音 sec_uid 输入框：可直接粘贴主页链接（douyin.com/user/MS4w...）或 sec_uid */
export function DouyinUidInput({ value, onChange, label }: { value: string; onChange: (uid: string) => void; label: string }) {
  const [note, setNote] = useState("");
  const noteId = useId();
  return (
    <>
      <div className="flex items-center gap-1">
        <input
          className="field tnum !h-8 !py-0"
          value={value}
          aria-label={label}
          aria-describedby={note ? noteId : undefined}
          placeholder="sec_uid 或抖音主页链接"
          onChange={(e) => {
            const text = e.target.value;
            const uid = douyinSecUidOf(text);
            if (text.trim() && !uid) {
              setNote("看不出 sec_uid：要填 douyin.com/user/ 后面 MS4w 开头那串字符，或直接粘贴主页链接");
              return;
            }
            setNote("");
            onChange(uid);
          }}
        />
        {value ? (
          <a href={`https://www.douyin.com/user/${value}`} target="_blank" rel="noreferrer noopener" title="打开抖音主页核对" aria-label={`打开${label}对应的抖音主页`} className="shrink-0 rounded p-1.5 text-ink-3 hover:bg-sunken hover:text-ink">
            <ExternalLink className="size-3.5" aria-hidden />
          </a>
        ) : null}
      </div>
      {note && (
        <span id={noteId} className="mt-0.5 block text-[12px] text-high">
          {note}
        </span>
      )}
    </>
  );
}

/** 快手 eid 输入框：可直接粘贴主页链接（kuaishou.com/profile/3x...）或 eid */
export function KuaishouUidInput({ value, onChange, label }: { value: string; onChange: (uid: string) => void; label: string }) {
  const [note, setNote] = useState("");
  const noteId = useId();
  return (
    <>
      <div className="flex items-center gap-1">
        <input
          className="field tnum !h-8 !py-0"
          value={value}
          aria-label={label}
          aria-describedby={note ? noteId : undefined}
          placeholder="eid 或快手主页链接"
          onChange={(e) => {
            const text = e.target.value;
            const uid = kuaishouEidOf(text);
            if (text.trim() && !uid) {
              setNote("看不出 eid：要填 kuaishou.com/profile/ 后面 3x 开头那串字符，或直接粘贴主页链接");
              return;
            }
            setNote("");
            onChange(uid);
          }}
        />
        {value ? (
          <a href={`https://www.kuaishou.com/profile/${value}`} target="_blank" rel="noreferrer noopener" title="打开快手主页核对" aria-label={`打开${label}对应的快手主页`} className="shrink-0 rounded p-1.5 text-ink-3 hover:bg-sunken hover:text-ink">
            <ExternalLink className="size-3.5" aria-hidden />
          </a>
        ) : null}
      </div>
      {note && (
        <span id={noteId} className="mt-0.5 block text-[12px] text-high">
          {note}
        </span>
      )}
    </>
  );
}

/**
 * 微博账号信息源的「其它账号」：一行一个账号（账号名、uid）。
 * 表格行放在组件自己的状态里（空行、只填了一半的行也留着），只在外面换了数据时重新生成。
 */
export function WeiboAccountsTable({ value, onChange }: { value: unknown; onChange: (v: WeiboAccount[]) => void }) {
  const sig = JSON.stringify(value ?? []);
  const [state, setState] = useState(() => ({ sig, rows: weiboRowsOf(value) }));
  const [focusId, setFocusId] = useState<number | null>(null);
  let rows = state.rows;
  if (state.sig !== sig) {
    rows = weiboRowsOf(value);
    setState({ sig, rows });
  }
  const commit = (next: WeiboRow[]) => {
    const v = weiboAccountsOfRows(next);
    setState({ sig: JSON.stringify(v), rows: next });
    onChange(v);
  };
  const patch = (id: number, p: Partial<WeiboRow>) => commit(rows.map((r) => (r.id === id ? { ...r, ...p } : r)));
  const add = () => {
    const r = newWeiboRow();
    setFocusId(r.id);
    commit([...rows, r]);
  };
  // 从 Excel 复制的多行、多列：拆成多行，粘贴在空行上就替换这一行（沿用它的 id，光标不丢），否则插在这一行后面
  const paste = (r: WeiboRow, e: ClipboardEvent<HTMLInputElement>) => {
    const text = e.clipboardData.getData("text");
    if (!/[\t\n]/.test(text.trim())) return;
    const parsed = parsePastedWeibo(text);
    if (!parsed.length) return;
    e.preventDefault();
    const i = rows.findIndex((x) => x.id === r.id);
    const blank = !r.name.trim() && !r.uid;
    if (blank) parsed[0] = { ...parsed[0]!, id: r.id };
    commit([...rows.slice(0, blank ? i : i + 1), ...parsed, ...rows.slice(i + 1)]);
  };
  const dup = duplicateUidOf(rows);
  return (
    <div>
      {rows.length ? (
        <table className="w-full text-[13px]">
          <thead className="text-left text-[12px] text-ink-3">
            <tr>
              <th className="w-10 pr-2 pb-1 font-normal">#</th>
              <th className="pr-2 pb-1 font-normal">账号名</th>
              <th className="w-72 pr-2 pb-1 font-normal">微博 uid</th>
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
                    <input
                      className="field !h-8 !py-0"
                      maxLength={ACCOUNT_NAME_MAX}
                      value={r.name}
                      aria-label={`第 ${n} 个账号的账号名`}
                      placeholder="账号名（可不填）"
                      autoFocus={r.id === focusId}
                      onChange={(e) => patch(r.id, { name: e.target.value })}
                      onPaste={(e) => paste(r, e)}
                    />
                    {dup[i] ? <span className="mt-0.5 block text-[12px] text-mid">和第 {dup[i]} 个是同一个账号，保存时只留一个</span> : null}
                  </td>
                  <td className="py-1 pr-2">
                    <WeiboUidInput value={r.uid} label={`第 ${n} 个账号的微博 uid`} onChange={(uid) => patch(r.id, { uid })} />
                    {!r.uid && r.name.trim() ? <span className="mt-0.5 block text-[12px] text-high">请填写 uid</span> : null}
                  </td>
                  <td className="py-1 text-right">
                    <Button size="sm" variant="ghost" icon={<Trash2 className="size-3.5" aria-hidden />} aria-label={`删除第 ${n} 个账号`} onClick={() => commit(rows.filter((x) => x.id !== r.id))} />
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      ) : (
        <p className="text-[13px] text-ink-3">还没有。</p>
      )}
      <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1">
        <Button size="sm" icon={<Plus className="size-3.5" aria-hidden />} onClick={add}>
          添加账号
        </Button>
        <span className="text-[12px] text-ink-3">可以从 Excel 复制「账号名、uid」两列（uid 也可以是主页链接），粘贴到账号名格子里一次加多行。</span>
      </div>
    </div>
  );
}
