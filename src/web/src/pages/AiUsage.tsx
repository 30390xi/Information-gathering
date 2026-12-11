/**
 * 系统设置 → AI 模型：AI 消耗与成本（近 7 / 30 天）。
 * Token 数来自每次调用接口返回的 usage；费用按下面的单价估算，实际以服务商账单为准。
 */
import { useState } from "react";
import { Pencil, RotateCcw, Trash2, TriangleAlert } from "lucide-react";
import type { AiUsageBucket, AiUsageStats, ModelPrice } from "../../../shared/types.ts";
import { AI_PURPOSE_TEXT, BUILTIN_MODEL_PRICES, TOOL_PURPOSES } from "../../../shared/types.ts";
import { api } from "../lib/api.ts";
import { useApi } from "../lib/hooks.ts";
import { fmtDay, fmtNum, pct, weekday } from "../lib/format.ts";
import { ValueBars } from "../charts.tsx";
import { Button, ErrorNote, Panel, Segmented, Spinner, cx, useToast } from "../ui.tsx";

/** 金额：¥0 / ¥0.0021 / ¥12.34 / ¥1,234 */
export function fmtYuan(v: number): string {
  if (!v) return "¥0";
  if (v < 0.01) return `¥${v.toFixed(4)}`;
  if (v < 100) return `¥${v.toFixed(2)}`;
  return `¥${Math.round(v).toLocaleString("zh-CN")}`;
}

const priceText = (p: ModelPrice) => `命中 ${p.cacheHit} · 未命中 ${p.cacheMiss} · 输出 ${p.output}${p.peakMultiplier > 1 ? `，高峰 ×${p.peakMultiplier}` : ""}`;

function Kpi({ label, value, sub }: { label: string; value: string; sub: React.ReactNode }) {
  return (
    <div className="rounded-md border border-line px-4 py-3">
      <div className="text-[13px] text-ink-2">{label}</div>
      <div className="num mt-1 text-[24px] leading-tight font-semibold">{value}</div>
      <div className="mt-1 text-[12px] text-ink-3">{sub}</div>
    </div>
  );
}

function usageText(b: AiUsageBucket, tool: boolean): string {
  if (tool) return `计费 ${fmtNum(b.billable)} 次（有结果的成功调用）`;
  return `输入 ${fmtNum(b.prompt)}${b.cacheHit ? `（命中 ${pct(b.cacheHit, b.prompt)}）` : ""} · 输出 ${fmtNum(b.completion)}`;
}

/** models：各场景在用的模型（小写模型名 → 「研判主模型」「报告备用」这样的标签），没用量时也列出来方便先填单价 */
export function AiUsagePanel({ models }: { models: { model: string; tag: string }[] }) {
  const [days, setDays] = useState(7);
  const { data, error, reload, loading } = useApi<AiUsageStats>(`/api/ai/usage?days=${days}`, { refreshMs: 60_000 });

  return (
    <Panel
      title="AI 消耗与成本"
      className="mt-6"
      actions={
        <Segmented
          size="sm"
          label="统计范围"
          value={days}
          options={[
            { value: 7, label: "近 7 天" },
            { value: 30, label: "近 30 天" },
          ]}
          onChange={setDays}
        />
      }
    >
      {!data ? (
        error ? (
          <ErrorNote message={error} onRetry={() => void reload()} />
        ) : (
          <Spinner />
        )
      ) : (
        <div className={cx("space-y-6", loading && "opacity-70 transition-opacity")}>
          <Summary data={data} />
          <PriceTable data={data} inUse={models} onSaved={() => void reload()} />
          <p className="text-[12px] leading-relaxed text-ink-3">
            Token 数取自每次调用接口返回的用量；费用按上表单价估算，实际以服务商账单为准。DeepSeek 默认单价取自
            <a href="https://api-docs.deepseek.com/zh-cn/quick_start/pricing" target="_blank" rel="noreferrer noopener" className="mx-0.5 text-ink-2 underline-offset-2 hover:underline">
              官网价格页
            </a>
            （2026 年 12 月）：周一至周五北京时间 9:00–12:00、14:00–18:00 为高峰时段，价格是空闲时段的 2 倍；法定节假日按工作日估算，可能略高于实际。升级到这个版本之前的调用没有记录。
          </p>
        </div>
      )}
    </Panel>
  );
}

function Summary({ data }: { data: AiUsageStats }) {
  const t = data.total;
  if (!t.calls) {
    return (
      <p className="text-[14px] text-ink-2">
        近 {data.days} 天还没有 AI 调用记录。舆情研判、简报撰写、测试连接，以及 DeepSeek 联网搜索和正文兜底，都会记在这里。
      </p>
    );
  }
  const sentiment = data.byPurpose.find((p) => p.purpose === "sentiment");
  const perItem = sentiment && sentiment.items ? sentiment.cost / sentiment.items : null;
  const tokens = t.prompt + t.completion;
  // 有单价时按费用画，全都没有单价时按 Token 画
  const byCost = t.cost > 0;
  const bars = data.daily.map((d) => ({ key: d.day, label: fmtDay(d.day), value: byCost ? d.cost : d.prompt + d.completion }));
  return (
    <>
      {data.missingPrice.length > 0 && (
        <p className="flex items-start gap-2 rounded-md border border-mid/50 bg-mid/8 px-3 py-2 text-[13px]">
          <TriangleAlert className="mt-0.5 size-4 shrink-0 text-mid" aria-hidden />
          <span>
            {data.missingPrice.join("、")} 没有单价，这部分费用没有算进去。在下面的单价表里补上即可。
          </span>
        </p>
      )}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Kpi label={`近 ${data.days} 天预估费用`} value={fmtYuan(t.cost)} sub={<>按日均估算每月约 <span className="font-medium text-ink-2">{fmtYuan(data.monthly)}</span></>} />
        <Kpi label="每条研判" value={perItem === null ? "–" : fmtYuan(perItem)} sub={sentiment ? `共研判 ${fmtNum(sentiment.items)} 条` : "这段时间没有研判"} />
        <Kpi label="输入 Token" value={fmtNum(t.prompt)} sub={t.prompt ? `缓存命中 ${pct(t.cacheHit, t.prompt)}` : "–"} />
        <Kpi label="输出 Token" value={fmtNum(t.completion)} sub={tokens ? `高峰时段的 Token 占 ${pct(t.peakTokens, tokens)}` : "–"} />
      </div>
      <p className="text-[13px] text-ink-2">
        共调用 <span className="tnum font-medium text-ink">{fmtNum(t.calls)}</span> 次
        {t.failed > 0 && <>，其中失败 <span className="tnum font-medium text-high">{fmtNum(t.failed)}</span> 次</>}。今天 {fmtYuan(data.today.cost)}，调用 {fmtNum(data.today.calls)} 次。
      </p>
      <div>
        <h3 className="mb-1 text-[13px] font-medium text-ink-2">{byCost ? "每日费用（元）" : "每日 Token（没有单价，按用量画）"}</h3>
        <ValueBars
          data={bars}
          format={(v) => (byCost ? (v < 1 ? `¥${Number(v.toPrecision(2))}` : `¥${fmtNum(v)}`) : fmtNum(v))}
          summary={`近 ${data.days} 天 AI ${byCost ? `费用共 ${fmtYuan(t.cost)}` : `Token 共 ${fmtNum(tokens)}`}`}
          tooltip={(i) => {
            const d = data.daily[i]!;
            return (
              <>
                <div className="mb-1 text-ink-2">
                  {fmtDay(d.day)} {weekday(d.day)}
                </div>
                {[
                  ["费用", fmtYuan(d.cost)],
                  ["输入 Token", fmtNum(d.prompt)],
                  ["输出 Token", fmtNum(d.completion)],
                  ["调用", `${fmtNum(d.calls)} 次${d.failed ? `（失败 ${d.failed}）` : ""}`],
                ].map(([k, v]) => (
                  <div key={k} className="flex justify-between gap-3">
                    <span className="text-ink-2">{k}</span>
                    <span className="tnum font-semibold text-ink">{v}</span>
                  </div>
                ))}
              </>
            );
          }}
          tableHead={["日期", "调用", "输入 Token", "输出 Token", "费用"]}
          tableRow={(i) => {
            const d = data.daily[i]!;
            return [`${d.day} ${weekday(d.day)}`, fmtNum(d.calls), fmtNum(d.prompt), fmtNum(d.completion), fmtYuan(d.cost)];
          }}
        />
      </div>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[560px] text-[14px]">
          <thead className="border-b border-line text-left text-[13px] text-ink-2">
            <tr>
              <th className="py-2 pr-3 font-medium">用途</th>
              <th className="px-3 py-2 text-right font-medium">调用</th>
              <th className="px-3 py-2 font-medium">用量</th>
              <th className="py-2 pl-3 text-right font-medium">费用</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-line">
            {data.byPurpose.map((p) => (
              <tr key={p.purpose}>
                <td className="py-2 pr-3">
                  {AI_PURPOSE_TEXT[p.purpose]}
                  {p.purpose === "sentiment" && p.items > 0 && <span className="ml-2 text-[12px] text-ink-3">{fmtNum(p.items)} 条</span>}
                </td>
                <td className="tnum px-3 py-2 text-right">
                  {fmtNum(p.calls)}
                  {p.failed > 0 && <span className="ml-1 text-[12px] text-high">失败 {p.failed}</span>}
                </td>
                <td className="px-3 py-2 text-[13px] text-ink-2">{usageText(p, TOOL_PURPOSES.includes(p.purpose))}</td>
                <td className="tnum py-2 pl-3 text-right font-medium">{fmtYuan(p.cost)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}

type PriceForm = { cacheHit: string; cacheMiss: string; output: string; peakMultiplier: string };

function PriceTable({ data, inUse, onSaved }: { data: AiUsageStats; inUse: { model: string; tag: string }[]; onSaved: () => void }) {
  const toast = useToast();
  const [editing, setEditing] = useState<string | null>(null);
  const [form, setForm] = useState<PriceForm>({ cacheHit: "", cacheMiss: "", output: "", peakMultiplier: "1" });
  const [tools, setTools] = useState({ search: "", fetch: "" });
  const [saving, setSaving] = useState(false);
  const pricing = data.pricing;
  const used = new Map(data.byModel.map((m) => [m.model.toLowerCase(), m]));
  const tagOf = new Map(inUse.map((m) => [m.model.toLowerCase(), m.tag]));
  const models = [...new Set([...data.byModel.map((m) => m.model), ...inUse.map((m) => m.model)].map((m) => m.toLowerCase()))];
  const toolBuckets = Object.fromEntries(data.byPurpose.filter((p) => TOOL_PURPOSES.includes(p.purpose)).map((p) => [p.purpose, p]));

  const save = async (patch: Record<string, unknown>, done: string) => {
    setSaving(true);
    try {
      await api.put("/api/settings/ai-pricing", patch);
      toast(done);
      setEditing(null);
      onSaved();
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setSaving(false);
    }
  };
  const removeModel = async (model: string) => {
    if (!confirm(`删除「${model}」的历史用量记录与自定义单价？（不影响已保存的模型配置）`)) return;
    setSaving(true);
    try {
      await api.del(`/api/ai/usage/model?model=${encodeURIComponent(model)}`);
      toast(`已删除「${model}」的用量记录`);
      if (editing === model) setEditing(null);
      onSaved();
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setSaving(false);
    }
  };
  const startEdit = (model: string) => {
    const p = pricing.models[model];
    setForm(p ? { cacheHit: String(p.cacheHit), cacheMiss: String(p.cacheMiss), output: String(p.output), peakMultiplier: String(p.peakMultiplier) } : { cacheHit: "", cacheMiss: "", output: "", peakMultiplier: "1" });
    setEditing(model);
  };
  const input = (k: keyof PriceForm, label: string) => (
    <label className="flex items-center gap-1.5 text-[13px]">
      <span className="text-ink-2">{label}</span>
      <input inputMode="decimal" className="field !w-20 !py-1 text-[13px]" value={form[k]} onChange={(e) => setForm({ ...form, [k]: e.target.value })} />
    </label>
  );

  return (
    <div>
      <h3 className="mb-2 text-[13px] font-medium text-ink-2">单价（元 / 百万 Token，空闲时段）</h3>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[640px] text-[14px]">
          <thead className="border-b border-line text-left text-[13px] text-ink-2">
            <tr>
              <th className="py-2 pr-3 font-medium">模型</th>
              <th className="px-3 py-2 font-medium">单价</th>
              <th className="px-3 py-2 text-right font-medium">近 {data.days} 天费用</th>
              <th className="py-2 pl-3" />
            </tr>
          </thead>
          <tbody className="divide-y divide-line">
            {models.map((model) => {
              const p = pricing.models[model] ?? null;
              const custom = pricing.custom.includes(model);
              const u = used.get(model);
              return (
                <tr key={model} className="align-top">
                  <td className="py-2 pr-3">
                    <span className="font-mono text-[13px]">{model}</span>
                    {tagOf.get(model) && <span className="ml-2 rounded bg-sign-wash px-1.5 py-0.5 text-[12px] whitespace-nowrap">{tagOf.get(model)}</span>}
                    {u && <div className="text-[12px] text-ink-3">{usageText(u, false)}</div>}
                  </td>
                  <td className="px-3 py-2 text-[13px]">
                    {editing === model ? (
                      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                        {input("cacheHit", "缓存命中输入")}
                        {input("cacheMiss", "未命中输入")}
                        {input("output", "输出")}
                        <label className="flex items-center gap-1.5">
                          <span className="text-ink-2">高峰时段</span>
                          <select className="field !w-auto !py-1 text-[13px]" value={form.peakMultiplier} onChange={(e) => setForm({ ...form, peakMultiplier: e.target.value })}>
                            <option value="1">不分时段</option>
                            <option value="2">2 倍（DeepSeek）</option>
                          </select>
                        </label>
                      </div>
                    ) : p ? (
                      <>
                        {priceText(p)}
                        <span className="ml-2 text-[12px] text-ink-3">{custom ? "已修改" : "官网参考价"}</span>
                      </>
                    ) : (
                      <span className="text-mid">没有单价，费用不计入</span>
                    )}
                  </td>
                  <td className="tnum px-3 py-2 text-right">{u ? (p ? fmtYuan(u.cost) : "–") : "–"}</td>
                  <td className="py-2 pl-3 text-right whitespace-nowrap">
                    {editing === model ? (
                      <>
                        <Button size="sm" variant="primary" busy={saving} onClick={() => void save({ models: { [model]: form } }, `已保存「${model}」的单价`)}>
                          保存
                        </Button>
                        <Button size="sm" variant="ghost" onClick={() => setEditing(null)}>
                          取消
                        </Button>
                      </>
                    ) : (
                      <>
                        <Button size="sm" variant="ghost" icon={<Pencil className="size-3.5" aria-hidden />} onClick={() => startEdit(model)}>
                          {p ? "修改" : "设置单价"}
                        </Button>
                        {custom && BUILTIN_MODEL_PRICES[model] && (
                          <Button size="sm" variant="ghost" icon={<RotateCcw className="size-3.5" aria-hidden />} onClick={() => void save({ models: { [model]: null } }, `「${model}」已恢复官网参考价`)}>
                            恢复默认
                          </Button>
                        )}
                        {!tagOf.has(model) && (
                          <Button size="sm" variant="ghost" icon={<Trash2 className="size-3.5 text-high" aria-hidden />} onClick={() => void removeModel(model)}>
                            删除
                          </Button>
                        )}
                      </>
                    )}
                  </td>
                </tr>
              );
            })}
            <tr className="align-top">
              <td className="py-2 pr-3">
                联网搜索、正文兜底
                <div className="text-[12px] text-ink-3">DeepSeek Search / Fetch，按次计费</div>
              </td>
              <td className="px-3 py-2 text-[13px]">
                {editing === "tools" ? (
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                    {(["search", "fetch"] as const).map((k) => (
                      <label key={k} className="flex items-center gap-1.5">
                        <span className="text-ink-2">{k === "search" ? "联网搜索" : "正文兜底"}</span>
                        <input inputMode="decimal" className="field !w-20 !py-1 text-[13px]" value={tools[k]} onChange={(e) => setTools({ ...tools, [k]: e.target.value })} />
                        <span className="text-ink-3">元 / 千次</span>
                      </label>
                    ))}
                  </div>
                ) : (
                  <>
                    联网搜索 {pricing.search} 元 / 千次 · 正文兜底 {pricing.fetch} 元 / 千次
                    <span className="ml-2 text-[12px] text-ink-3">只有返回了结果的调用计费</span>
                  </>
                )}
              </td>
              <td className="tnum px-3 py-2 text-right">{toolBuckets.search || toolBuckets.fetch ? fmtYuan((toolBuckets.search?.cost ?? 0) + (toolBuckets.fetch?.cost ?? 0)) : "–"}</td>
              <td className="py-2 pl-3 text-right whitespace-nowrap">
                {editing === "tools" ? (
                  <>
                    <Button size="sm" variant="primary" busy={saving} onClick={() => void save({ search: tools.search, fetch: tools.fetch }, "已保存联网搜索、正文兜底的单价")}>
                      保存
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => setEditing(null)}>
                      取消
                    </Button>
                  </>
                ) : (
                  <Button
                    size="sm"
                    variant="ghost"
                    icon={<Pencil className="size-3.5" aria-hidden />}
                    onClick={() => {
                      setTools({ search: String(pricing.search), fetch: String(pricing.fetch) });
                      setEditing("tools");
                    }}
                  >
                    修改
                  </Button>
                )}
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>
  );
}
