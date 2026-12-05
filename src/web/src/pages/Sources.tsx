import { CircleAlert, CircleCheck, Plus, RefreshCw } from "lucide-react";
import type { SourceView } from "../../../shared/types.ts";
import { PLATFORM_LABEL, sourceKindText } from "../../../shared/types.ts";
import { api } from "../lib/api.ts";
import { useApi } from "../lib/hooks.ts";
import { fmtAgo } from "../lib/format.ts";
import { navigate } from "../lib/router.ts";
import { Button, ErrorNote, Spinner, Toggle, cx, useToast } from "../ui.tsx";

const SETUP: Record<string, { text: string; href: string }> = {
  weibo: { text: "粘贴微博 Cookie", href: "#/settings/accounts" },
  deepseek: { text: "填写 DeepSeek 密钥", href: "#/settings/ai" },
  local: { text: "运行本机采集器", href: "#/settings/collector" },
};

export function SourcesPage() {
  const { data, error, reload, setData } = useApi<SourceView[]>("/api/sources", { refreshMs: 30_000 });
  const toast = useToast();
  if (!data) return error ? <ErrorNote message={error} onRetry={() => void reload()} /> : <Spinner />;

  const toggle = async (s: SourceView, enabled: boolean) => {
    try {
      const v = await api.put<SourceView>(`/api/sources/${encodeURIComponent(s.id)}`, { enabled });
      setData(data.map((x) => (x.id === v.id ? v : x)));
      toast(enabled ? `已启用「${s.name}」` : `已停用「${s.name}」`);
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), "error");
    }
  };
  const runFeed = async (s: SourceView) => {
    try {
      await api.post(`/api/sources/${encodeURIComponent(s.id)}/run`);
      toast(`开始抓取「${s.name}」`);
      setTimeout(() => void reload(), 4000);
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), "error");
    }
  };

  const groups: { title: string; hint: string; list: SourceView[] }[] = [
    { title: "公共源", hint: "对所有项目生效，项目可以单独关闭某个公共源。", list: data.filter((s) => s.scope === "public") },
    { title: "专属源", hint: "只对勾选了它的项目生效，比如某个省的媒体官网。", list: data.filter((s) => s.scope === "project") },
  ];

  return (
    <div className="max-w-[1180px]">
      <header className="mb-5 flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-[26px] font-bold">信息源</h1>
          <p className="mt-1.5 max-w-[46em] text-ink-2">
            搜索型信息源拿项目的搜索词去搜，跟随项目的采集周期；订阅型信息源按自己的周期抓栏目页或 RSS 的最新内容，再用项目关键词匹配。
          </p>
        </div>
        <Button variant="primary" icon={<Plus className="size-4" aria-hidden />} onClick={() => navigate("/sources/new")}>
          添加信息源
        </Button>
      </header>
      <div className="space-y-7">
        {groups.map((g) => (
          <section key={g.title} aria-labelledby={`sg-${g.title}`}>
            <h2 id={`sg-${g.title}`} className="text-[16px] font-semibold">
              {g.title}
            </h2>
            <p className="mt-0.5 mb-2.5 text-[13px] text-ink-3">{g.hint}</p>
            {g.list.length ? (
              <div className="overflow-x-auto rounded-lg border border-line bg-panel">
                <table className="w-full min-w-[760px] text-[14px]">
                  <thead className="bg-sunken text-left text-[13px] text-ink-2">
                    <tr>
                      <th className="px-4 py-2 font-medium">名称</th>
                      <th className="px-3 py-2 font-medium">类型</th>
                      <th className="px-3 py-2 font-medium">状态</th>
                      <th className="px-3 py-2 text-right font-medium">项目</th>
                      <th className="px-3 py-2 text-right font-medium">7 天命中</th>
                      <th className="px-3 py-2 font-medium">启用</th>
                      <th className="px-3 py-2" />
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-line">
                    {g.list.map((s) => (
                      <SourceRow key={s.id} s={s} onToggle={(v) => void toggle(s, v)} onRun={() => void runFeed(s)} />
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <p className="rounded-lg border border-line bg-panel px-4 py-4 text-ink-2">
                还没有{g.title}。
                <a href="#/sources/new" className="ml-1 text-ink underline-offset-2 hover:underline">
                  添加一个
                </a>
              </p>
            )}
          </section>
        ))}
      </div>
    </div>
  );
}

function SourceRow({ s, onToggle, onRun }: { s: SourceView; onToggle: (v: boolean) => void; onRun: () => void }) {
  const sites = Array.isArray(s.config.sites) ? (s.config.sites as string[]) : [];
  const setup = !s.available && s.enabled ? SETUP[s.type] : undefined;
  return (
    <tr className={cx(!s.enabled && "text-ink-3")}>
      <td className="px-4 py-3 align-top">
        <a href={`#/sources/${encodeURIComponent(s.id)}`} className="font-medium text-ink no-underline hover:underline">
          {s.name}
        </a>
        <div className="text-[12px] text-ink-3">
          {sites.length ? `${sites.slice(0, 3).join("、")}${sites.length > 3 ? ` 等 ${sites.length} 个域名` : ""}` : PLATFORM_LABEL[s.platform]}
        </div>
      </td>
      <td className="px-3 py-3 align-top text-[13px]">
        {sourceKindText(s).type}
        <div className="text-[12px] text-ink-3">{sourceKindText(s).mode}</div>
      </td>
      <td className="px-3 py-3 align-top text-[13px]">
        {!s.enabled ? (
          "已停用"
        ) : !s.available ? (
          <span className="inline-flex items-start gap-1">
            <CircleAlert className="mt-0.5 size-3.5 shrink-0 text-mid" aria-hidden />
            <span>
              {s.unavailableReason}
              {setup && (
                <a href={setup.href} className="ml-1 text-ink underline-offset-2 hover:underline">
                  {setup.text}
                </a>
              )}
            </span>
          </span>
        ) : s.lastStatus === "failed" ? (
          <span className="inline-flex items-start gap-1" title={s.lastError ?? ""}>
            <CircleAlert className="mt-0.5 size-3.5 shrink-0 text-high" aria-hidden />
            <span className="line-clamp-2">上次失败：{s.lastError}</span>
          </span>
        ) : s.lastRunAt ? (
          <span className="inline-flex items-center gap-1">
            <CircleCheck className="size-3.5 text-ok" aria-hidden />
            {fmtAgo(s.lastRunAt)}正常，{s.lastCount} 条
          </span>
        ) : (
          <span className="text-ink-3">还没运行过</span>
        )}
      </td>
      <td className="tnum px-3 py-3 text-right align-top">{s.projectCount}</td>
      <td className="tnum px-3 py-3 text-right align-top">{s.mentions7d}</td>
      <td className="px-3 py-3 align-top">
        <Toggle checked={s.enabled} onChange={onToggle} label={`启用 ${s.name}`} />
      </td>
      <td className="px-3 py-3 text-right align-top">
        {s.mode === "feed" && s.enabled && (
          <Button size="sm" variant="ghost" icon={<RefreshCw className="size-3.5" aria-hidden />} onClick={onRun}>
            立即抓取
          </Button>
        )}
      </td>
    </tr>
  );
}
