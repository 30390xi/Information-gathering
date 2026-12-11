import { useState } from "react";
import { Copy, Plus, Trash2 } from "lucide-react";
import type { ApiKeyView } from "../../../shared/types.ts";
import { api } from "../lib/api.ts";
import { copyText } from "../lib/clipboard.ts";
import { useApi } from "../lib/hooks.ts";
import { fmtAgo, fmtTime } from "../lib/format.ts";
import { Button, Dialog, ErrorNote, Field, Panel, Spinner, cx, useToast } from "../ui.tsx";
import { useProjects } from "../App.tsx";

const ENDPOINTS: [string, string, string][] = [
  ["GET", "/projects", "项目列表（含近 7 天情感统计）"],
  ["GET", "/projects/{id}", "项目详情"],
  ["GET", "/mentions", "舆情列表，可跨项目；带 updated_since 做增量同步"],
  ["GET", "/projects/{id}/mentions", "某个项目的舆情列表"],
  ["GET", "/mentions/{id}", "舆情详情，含正文"],
  ["GET", "/projects/{id}/stats?days=30", "情感分布、每日趋势、平台、类别统计"],
  ["GET", "/briefs", "舆情简报列表；可按 project_id、scope（all / project）、period（daily / weekly）筛选"],
  ["GET", "/briefs/latest", "最新一份简报（参数同上）；加 format=markdown 直接返回 Markdown"],
  ["GET", "/briefs/{id}", "简报全文：声量变化、核心负面事件、高频槽点、应对建议、Markdown"],
  ["POST", "/briefs", "按需生成简报：{ period, projectId?, endDay?, wait?, push? }"],
  ["POST", "/ingest", "推送内容（需要「推送」权限），供采购的数据服务或本机采集器使用"],
  ["GET", "/collector/hello", "本机采集器测试连接（需要「推送」权限）：返回版本、密钥名称、各平台的任务数"],
  ["GET", "/collector/tasks", "本机采集器的任务清单（需要「推送」权限）；sites 参数只取这台负责的平台"],
  ["POST", "/collector/heartbeat", "本机采集器心跳（需要「推送」权限）：报告在线和各平台登录状态，离线或登录失效时触发实时预警"],
];

export function ApiPage() {
  const toast = useToast();
  const { projects } = useProjects();
  const keys = useApi<ApiKeyView[]>("/api/apikeys");
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState("");
  const [scopes, setScopes] = useState<("read" | "ingest")[]>(["read"]);
  const [projectIds, setProjectIds] = useState<number[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [created, setCreated] = useState<string | null>(null);
  const [removing, setRemoving] = useState<ApiKeyView | null>(null);
  const base = `${window.location.origin}/open/v1`;

  const create = async () => {
    setError(null);
    try {
      const r = await api.post<{ key: string; view: ApiKeyView }>("/api/apikeys", { name, scopes, projectIds });
      setCreating(false);
      setCreated(r.key);
      setName("");
      setScopes(["read"]);
      setProjectIds([]);
      void keys.reload();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const revoke = async (k: ApiKeyView) => {
    await api.post(`/api/apikeys/${k.id}/revoke`);
    toast(`已停用「${k.name}」，它立即失效`);
    void keys.reload();
  };

  const remove = async (k: ApiKeyView) => {
    await api.del(`/api/apikeys/${k.id}`);
    setRemoving(null);
    toast("密钥已删除");
    void keys.reload();
  };

  const copy = (text: string) => void copyText(text).then((ok) => toast(ok ? "已复制" : "浏览器不允许自动复制，请手动选中复制", ok ? "ok" : "error"));
  const projectName = (id: number) => projects.find((p) => p.id === id)?.name ?? `#${id}`;

  return (
    <div className="max-w-[1100px]">
      <header className="mb-5 flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-[26px] font-bold">开放接口</h1>
          <p className="mt-1.5 max-w-[46em] text-ink-2">自家平台通过接口读取各项目的舆情和统计，或把采购的数据推送进来。每个调用方建一个密钥，可以限定权限和能看到的项目。</p>
        </div>
        <Button variant="primary" icon={<Plus className="size-4" aria-hidden />} onClick={() => setCreating(true)}>
          新建密钥
        </Button>
      </header>

      <Panel title="密钥" bodyClass="p-0" className="mb-6">
        {!keys.data ? (
          <div className="p-4">{keys.error ? <ErrorNote message={keys.error} /> : <Spinner />}</div>
        ) : !keys.data.length ? (
          <p className="px-4 py-4 text-ink-2">还没有密钥。新建一个，把它交给要调用接口的系统。</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[760px] text-[14px]">
              <thead className="bg-sunken text-left text-[13px] text-ink-2">
                <tr>
                  <th className="px-4 py-2 font-medium">名称</th>
                  <th className="px-3 py-2 font-medium">密钥开头</th>
                  <th className="px-3 py-2 font-medium">权限</th>
                  <th className="px-3 py-2 font-medium">可见项目</th>
                  <th className="px-3 py-2 font-medium">最近使用</th>
                  <th className="px-3 py-2" />
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {keys.data.map((k) => (
                  <tr key={k.id} className={cx(k.revokedAt && "text-ink-3")}>
                    <td className="px-4 py-2.5">
                      {k.name}
                      <div className="text-[12px] text-ink-3">创建于 {fmtTime(k.createdAt)}</div>
                    </td>
                    <td className="px-3 py-2.5 font-mono text-[13px]">{k.prefix}…</td>
                    <td className="px-3 py-2.5 text-[13px]">{k.scopes.map((s) => (s === "read" ? "读取" : "推送")).join("、")}</td>
                    <td className="px-3 py-2.5 text-[13px]">{k.projectIds ? k.projectIds.map(projectName).join("、") : "全部项目"}</td>
                    <td className="px-3 py-2.5 text-[13px]">{k.revokedAt ? `已停用（${fmtTime(k.revokedAt)}）` : k.lastUsedAt ? fmtAgo(k.lastUsedAt) : "没用过"}</td>
                    <td className="px-3 py-2.5 text-right whitespace-nowrap">
                      {!k.revokedAt && (
                        <Button size="sm" variant="ghost" onClick={() => void revoke(k)}>
                          停用
                        </Button>
                      )}
                      <Button size="sm" variant="ghost" aria-label={`删除 ${k.name}`} icon={<Trash2 className="size-3.5" aria-hidden />} onClick={() => setRemoving(k)} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>

      <Panel title="调用说明">
        <div className="space-y-5 text-[14px]">
          <div>
            <p className="mb-1.5 font-medium">接口地址与鉴权</p>
            <CodeLine text={base} onCopy={copy} />
            <p className="mt-2 text-ink-2">
              请求头带上 <code className="rounded bg-sunken px-1">Authorization: Bearer 你的密钥</code>。每个密钥每分钟最多 120 次请求。完整字段说明见
              <a href="/open/v1/openapi.json" target="_blank" rel="noreferrer noopener" className="ml-1 text-ink underline-offset-2 hover:underline">
                OpenAPI 文档
              </a>
              ，可以直接导入 Apifox 或 Postman。
            </p>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full min-w-[640px] text-[13px]">
              <tbody className="divide-y divide-line">
                {ENDPOINTS.map(([method, path, desc]) => (
                  <tr key={method + path}>
                    <td className="w-16 py-2 pr-3 font-mono font-semibold">{method}</td>
                    <td className="py-2 pr-3 font-mono">{path}</td>
                    <td className="py-2 text-ink-2">{desc}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div>
            <p className="mb-1.5 font-medium">增量同步（推荐）</p>
            <p className="mb-2 text-ink-2">
              每隔一段时间调用一次，带上上次拿到的最大 <code className="rounded bg-sunken px-1">updatedAt</code>。AI 研判完成、人工校正之后记录会更新，所以情感分的变化也能同步到。返回按 updatedAt 升序，每页最多 200 条。
            </p>
            <CodeLine text={`curl -H "Authorization: Bearer yq_..." "${base}/mentions?updated_since=2026-12-01T00:00:00Z&page_size=200"`} onCopy={copy} />
          </div>
          <div>
            <p className="mb-1.5 font-medium">常用筛选</p>
            <p className="text-ink-2">
              <code className="rounded bg-sunken px-1">sentiment=negative</code> 只要差评，<code className="rounded bg-sunken px-1">days=7</code> 最近 7 天，<code className="rounded bg-sunken px-1">platform=weibo</code> 按平台，
              <code className="rounded bg-sunken px-1">risk=high</code> 高风险，<code className="rounded bg-sunken px-1">relevance=all</code> 包含被判为不相关的。
            </p>
          </div>
        </div>
      </Panel>

      <Dialog
        open={creating}
        onClose={() => setCreating(false)}
        title="新建密钥"
        footer={
          <>
            <Button variant="ghost" onClick={() => setCreating(false)}>
              取消
            </Button>
            <Button variant="primary" onClick={() => void create()}>
              创建
            </Button>
          </>
        }
      >
        <div className="space-y-4">
          <Field label="名称" hint="写清楚是谁在用，方便以后停用">
            <input className="field" value={name} onChange={(e) => setName(e.target.value)} placeholder="例如：智慧景区平台" autoFocus />
          </Field>
          <fieldset className="border-0 p-0">
            <legend className="mb-1.5 text-[13px] font-medium">权限</legend>
            <label className="flex items-center gap-2">
              <input type="checkbox" className="size-4 accent-[var(--c-btn)]" checked={scopes.includes("read")} onChange={(e) => setScopes(e.target.checked ? [...new Set([...scopes, "read" as const])] : scopes.filter((s) => s !== "read"))} />
              读取：项目、舆情、统计
            </label>
            <label className="mt-1.5 flex items-center gap-2">
              <input type="checkbox" className="size-4 accent-[var(--c-btn)]" checked={scopes.includes("ingest")} onChange={(e) => setScopes(e.target.checked ? [...new Set([...scopes, "ingest" as const])] : scopes.filter((s) => s !== "ingest"))} />
              推送：写入内容（采购的数据服务、本机采集器）
            </label>
          </fieldset>
          <fieldset className="border-0 p-0">
            <legend className="mb-1.5 text-[13px] font-medium">可见项目</legend>
            <p className="mb-2 text-[12px] text-ink-3">都不勾表示全部项目（包括以后新建的）。</p>
            <div className="grid max-h-48 grid-cols-2 gap-1.5 overflow-y-auto">
              {projects.map((p) => (
                <label key={p.id} className="flex items-center gap-2 text-[13px]">
                  <input type="checkbox" className="size-4 accent-[var(--c-btn)]" checked={projectIds.includes(p.id)} onChange={(e) => setProjectIds(e.target.checked ? [...projectIds, p.id] : projectIds.filter((x) => x !== p.id))} />
                  {p.name}
                </label>
              ))}
            </div>
          </fieldset>
          {error && <ErrorNote message={error} />}
        </div>
      </Dialog>

      <Dialog open={created !== null} onClose={() => setCreated(null)} title="密钥已创建" footer={<Button variant="primary" onClick={() => setCreated(null)}>我已保存</Button>}>
        <p className="mb-3 text-ink-2">这是唯一一次能看到完整密钥的机会，请现在复制并保存到调用方的配置里。丢了只能停用后重新建。</p>
        {created && <CodeLine text={created} onCopy={copy} />}
      </Dialog>

      <Dialog
        open={removing !== null}
        onClose={() => setRemoving(null)}
        title={`删除密钥「${removing?.name ?? ""}」？`}
        footer={
          <>
            <Button variant="ghost" onClick={() => setRemoving(null)}>
              取消
            </Button>
            <Button variant="danger" onClick={() => removing && void remove(removing)}>
              删除
            </Button>
          </>
        }
      >
        <p className="text-ink-2">删除后用这个密钥的系统会立即无法调用接口。</p>
      </Dialog>
    </div>
  );
}

function CodeLine({ text, onCopy }: { text: string; onCopy: (t: string) => void }) {
  return (
    <div className="flex items-start gap-2 rounded-md border border-line bg-sunken px-3 py-2">
      <code className="min-w-0 flex-1 font-mono text-[13px] break-all">{text}</code>
      <button type="button" onClick={() => onCopy(text)} aria-label="复制" className="rounded p-1 text-ink-3 hover:bg-panel hover:text-ink">
        <Copy className="size-3.5" aria-hidden />
      </button>
    </div>
  );
}
