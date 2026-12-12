import { useEffect, useState } from "react";
import { ArrowDown, ArrowUp, CircleCheck, CircleX, Copy, Pencil, PlugZap, Plus, RefreshCw, Trash2, TriangleAlert, X } from "lucide-react";
import type { AiProfileHealth, AiProfileMutation, AiProfileView, AiScene, AiSettingsView, AiTestResult } from "../../../shared/types.ts";
import { AI_MAX_CHAIN, AI_MAX_CONCURRENCY, AI_MAX_PROFILES, AI_SCENES, AI_SCENE_TEXT } from "../../../shared/types.ts";
import { api } from "../lib/api.ts";
import { fmtAgo, fmtNum } from "../lib/format.ts";
import { Button, Dialog, ErrorNote, Field, Panel, Toggle, cx, useToast } from "../ui.tsx";
import { AiUsagePanel } from "./AiUsage.tsx";

export type AiPresets = Record<string, { label: string; baseUrl: string; model: string; extraBody: string; jsonMode: boolean; hint: string }>;
type HealthMap = Map<string, AiProfileHealth>;

/**
 * 「系统设置 → AI 模型」：上面按场景排主模型和备用模型（含总开关、每批条数、并发数、每日上限），
 * 中间是保存的多套模型配置，下面是用量与费用。
 */
export function AiSection({
  initial,
  presets,
  blockReason,
  pending,
  health,
  onSaved,
}: {
  initial: AiSettingsView;
  presets: AiPresets;
  blockReason: string | null;
  pending: number;
  /** /api/system 每 20 秒刷新的运行状态（冷却倒计时） */
  health: AiProfileHealth[] | null;
  onSaved: () => void;
}) {
  const toast = useToast();
  const [view, setView] = useState(initial);
  const [retrying, setRetrying] = useState(false);
  useEffect(() => setView(initial), [initial]);
  const healthMap: HealthMap = new Map((health ?? view.health).map((h) => [h.id, h]));
  const changed = (next: AiSettingsView) => {
    setView(next);
    onSaved();
  };
  const retryNow = async () => {
    setRetrying(true);
    try {
      const r = await api.post<{ cleared: number; pending: number }>("/api/ai/retry-pending");
      toast(r.cleared > 0 ? `已解除 ${r.cleared} 条退避等待，正在立即研判` : r.pending > 0 ? `已触发立即研判（待处理 ${r.pending} 条）` : "当前没有待研判记录");
      onSaved();
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setRetrying(false);
    }
  };
  return (
    <section id="ai" className="scroll-mt-20 space-y-6">
      {blockReason && pending > 0 && <ErrorNote message={`${blockReason}。现在有 ${pending} 条舆情在等待研判，配置好后会自动处理。`} />}
      {pending > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-line bg-panel px-4 py-2.5 text-[13px]">
          <span className="text-ink-2">
            当前有 <strong className="tnum font-semibold text-ink">{fmtNum(pending)}</strong> 条舆情正在等待研判（含失败退避重试中的记录）。
          </span>
          <Button size="sm" busy={retrying} icon={<RefreshCw className="size-3.5" aria-hidden />} onClick={() => void retryNow()}>
            立即重试（解除等待）
          </Button>
        </div>
      )}
      <SceneCard view={view} health={healthMap} onSaved={changed} />
      <ProfileList view={view} presets={presets} health={healthMap} onChanged={changed} />
      <AiUsagePanel models={usageTags(view)} />
    </section>
  );
}

/* ------------------------------------------------------------------ *
 * 状态
 * ------------------------------------------------------------------ */

type Status = { tone: "ok" | "warn" | "bad" | "muted"; text: string; detail?: string };

function statusOf(p: AiProfileView, h: AiProfileHealth | undefined): Status {
  if (!p.enabled) return { tone: "muted", text: "已停用" };
  if (!p.complete) return { tone: "bad", text: p.hasApiKey ? "没填完整" : "缺密钥" };
  if (h?.coolingUntil) {
    const min = Math.max(1, Math.ceil((Date.parse(h.coolingUntil) - Date.now()) / 60_000));
    return { tone: "bad", text: `冷却中，约 ${min} 分钟后再试`, detail: h.lastError ?? undefined };
  }
  if (h && h.failures > 0) return { tone: "warn", text: `最近连续失败 ${h.failures} 次`, detail: h.lastError ?? undefined };
  if (h?.lastOkAt) return { tone: "ok", text: `正常（${fmtAgo(h.lastOkAt)}调用成功）` };
  return { tone: "ok", text: "就绪" };
}

function StatusText({ s }: { s: Status }) {
  return (
    <span className={cx("inline-flex items-center gap-1 text-[12px]", s.tone === "bad" ? "text-high" : s.tone === "warn" ? "text-mid" : s.tone === "muted" ? "text-ink-3" : "text-ink-2")} title={s.detail}>
      <span aria-hidden className={cx("inline-block size-1.5 rounded-full", s.tone === "ok" ? "bg-ok" : s.tone === "warn" ? "bg-mid" : s.tone === "bad" ? "bg-high" : "bg-ink-3")} />
      {s.text}
    </span>
  );
}

const usable = (p: AiProfileView | undefined, h: AiProfileHealth | undefined) => Boolean(p && p.enabled && p.complete) && !h?.coolingUntil;

/** 用量面板里标出每个模型在哪个场景用 */
function usageTags(view: AiSettingsView): { model: string; tag: string }[] {
  const byId = new Map(view.profiles.map((p) => [p.id, p]));
  const tags = new Map<string, string[]>();
  for (const scene of AI_SCENES) {
    const chain = scene === "report" && !view.scenes.report.length ? [] : view.scenes[scene];
    chain.forEach((id, i) => {
      const p = byId.get(id);
      if (!p?.model) return;
      const key = p.model.toLowerCase();
      tags.set(key, [...(tags.get(key) ?? []), `${scene === "sentiment" ? "研判" : "报告"}${i === 0 ? "主模型" : "备用"}`]);
    });
  }
  return [...tags].map(([model, t]) => ({ model, tag: [...new Set(t)].join("、") }));
}

/* ------------------------------------------------------------------ *
 * 场景分配
 * ------------------------------------------------------------------ */

type SceneForm = { enabled: boolean; batchSize: number; concurrency: number; dailyLimit: number; sentiment: string[]; report: string[]; reportFollows: boolean };

const intIn = (n: number, min: number, max: number) => Number.isInteger(n) && n >= min && n <= max;

const sceneFormOf = (v: AiSettingsView): SceneForm => ({
  enabled: v.enabled,
  batchSize: v.batchSize,
  concurrency: v.concurrency,
  dailyLimit: v.dailyLimit,
  sentiment: [...v.scenes.sentiment],
  report: [...v.scenes.report],
  reportFollows: !v.scenes.report.length,
});

function SceneCard({ view, health, onSaved }: { view: AiSettingsView; health: HealthMap; onSaved: (v: AiSettingsView) => void }) {
  const toast = useToast();
  // 只在保存过的场景、全局参数变了时重置表单：在下面改模型配置不会冲掉这里还没保存的调整
  const savedKey = JSON.stringify([view.enabled, view.batchSize, view.concurrency, view.dailyLimit, view.scenes]);
  const [form, setForm] = useState(() => sceneFormOf(view));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => setForm(sceneFormOf(view)), [savedKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const known = new Set(view.profiles.map((p) => p.id));
  const payload = {
    enabled: form.enabled,
    batchSize: form.batchSize,
    concurrency: form.concurrency,
    dailyLimit: form.dailyLimit,
    scenes: { sentiment: form.sentiment.filter((id) => known.has(id)), report: form.reportFollows ? [] : form.report.filter((id) => known.has(id)) },
  };
  const dirty = JSON.stringify([payload.enabled, payload.batchSize, payload.concurrency, payload.dailyLimit, payload.scenes]) !== savedKey;
  // 超出范围服务端会悄悄改成最近的边界值，这里先拦下来说清楚
  const batchError = intIn(form.batchSize, 1, 20) ? null : "填 1–20 的整数";
  const concurrencyError = intIn(form.concurrency, 1, AI_MAX_CONCURRENCY) ? null : `填 1–${AI_MAX_CONCURRENCY} 的整数`;
  const byId = new Map(view.profiles.map((p) => [p.id, p]));
  const sentimentOk = payload.scenes.sentiment.some((id) => byId.get(id)?.enabled && byId.get(id)?.complete);

  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      onSaved(await api.put<AiSettingsView>("/api/settings/ai", payload));
      toast("AI 设置已保存");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Panel title="场景分配" actions={<span className="text-[13px] text-ink-3">今天已研判 <span className="tnum">{fmtNum(view.usedToday)}</span> 条</span>}>
      <div className="space-y-5">
        <label className="flex items-center gap-3">
          <Toggle checked={form.enabled} onChange={(v) => setForm({ ...form, enabled: v })} label="AI 总开关" />
          <span>
            AI 总开关<span className="block text-[12px] text-ink-3">关闭后研判暂停，简报、报告按规则生成</span>
          </span>
        </label>
        <div>
          <div className="grid gap-4 sm:grid-cols-3">
            <Field label="每批几条" hint="一次请求研判的条数，越大越省钱但越容易出错" error={batchError}>
              <input type="number" min={1} max={20} className="field" aria-invalid={Boolean(batchError)} value={form.batchSize} onChange={(e) => setForm({ ...form, batchSize: Number(e.target.value) })} />
            </Field>
            <Field label="并发数" hint={`同时发几批（1–${AI_MAX_CONCURRENCY}）。调大研判更快，费用不变；服务商报「请求过于频繁」（429）就调小`} error={concurrencyError}>
              <input
                type="number"
                min={1}
                max={AI_MAX_CONCURRENCY}
                className="field"
                aria-invalid={Boolean(concurrencyError)}
                value={form.concurrency}
                onChange={(e) => setForm({ ...form, concurrency: Number(e.target.value) })}
              />
            </Field>
            <Field label="每天最多研判" hint="超出后暂停到第二天，防止费用失控">
              <input type="number" min={0} className="field" value={form.dailyLimit} onChange={(e) => setForm({ ...form, dailyLimit: Number(e.target.value) })} />
            </Field>
          </div>
          {!batchError && !concurrencyError && (
            <p className="mt-2 text-[13px] text-ink-2">
              {form.concurrency > 1
                ? `同时最多研判 ${form.batchSize * form.concurrency} 条（每批 ${form.batchSize} 条 × 同时 ${form.concurrency} 批），哪批回来了就接着发下一批。`
                : `一批回来再发下一批，同时最多研判 ${form.batchSize} 条。`}
            </p>
          )}
        </div>

        <SceneChain
          scene="sentiment"
          hint="逐条判断相关性和 1–5 分情感，量大，适合便宜、快的模型。"
          chain={form.sentiment}
          onChange={(sentiment) => setForm({ ...form, sentiment })}
          profiles={view.profiles}
          health={health}
        />
        {!sentimentOk && (
          <p className="flex items-start gap-1.5 text-[13px] text-high">
            <TriangleAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden />
            舆情研判还没有可用的模型（要启用、填好地址、模型和密钥），AI 研判会暂停。
          </p>
        )}

        <div className="border-t border-line pt-4">
          <div className="mb-2 flex flex-wrap items-center gap-x-4 gap-y-1">
            <h3 className="text-[14px] font-semibold">{AI_SCENE_TEXT.report}</h3>
            <label className="flex items-center gap-2 text-[13px]">
              <input
                type="checkbox"
                className="size-4 accent-[var(--c-btn)]"
                checked={!form.reportFollows}
                onChange={(e) => setForm({ ...form, reportFollows: !e.target.checked, report: e.target.checked && !form.report.length ? [...form.sentiment] : form.report })}
              />
              单独指定模型
            </label>
          </div>
          <p className="mb-2 text-[13px] text-ink-3">简报和日报 / 周报 / 月报 / 专报的分析研判，调用少、要写得好，可以配写作更强的模型。</p>
          {form.reportFollows ? (
            <p className="rounded-md bg-sunken px-3 py-2 text-[13px] text-ink-2">
              跟随舆情研判：
              {payload.scenes.sentiment.length ? payload.scenes.sentiment.map((id) => byId.get(id)?.name ?? id).join(" → ") : "（研判还没有指定模型）"}
            </p>
          ) : (
            <SceneChain scene="report" chain={form.report} onChange={(report) => setForm({ ...form, report })} profiles={view.profiles} health={health} bare />
          )}
        </div>

        {error && <ErrorNote message={error} />}
        <div className="flex items-center gap-3">
          <Button variant="primary" busy={saving} disabled={!dirty || Boolean(batchError || concurrencyError)} onClick={() => void save()}>
            保存
          </Button>
          {dirty && <span className="text-[13px] text-ink-3">有改动还没保存</span>}
        </div>
      </div>
    </Panel>
  );
}

/** 一个场景的模型顺序：第一个是主模型，后面按顺序是备用；可以上移、下移、移除、添加 */
function SceneChain({
  scene,
  hint,
  chain,
  onChange,
  profiles,
  health,
  bare,
}: {
  scene: AiScene;
  hint?: string;
  chain: string[];
  onChange: (chain: string[]) => void;
  profiles: AiProfileView[];
  health: HealthMap;
  bare?: boolean;
}) {
  const byId = new Map(profiles.map((p) => [p.id, p]));
  const rows = chain.filter((id) => byId.has(id));
  const candidates = profiles.filter((p) => !rows.includes(p.id));
  const move = (i: number, d: -1 | 1) => {
    const next = [...rows];
    [next[i], next[i + d]] = [next[i + d]!, next[i]!];
    onChange(next);
  };
  // 主模型冷却中时，实际先用的是第一个能用的备用
  const firstUsable = rows.findIndex((id) => usable(byId.get(id), health.get(id)));
  return (
    <div>
      {!bare && (
        <>
          <h3 className="text-[14px] font-semibold">{AI_SCENE_TEXT[scene]}</h3>
          {hint && <p className="mt-0.5 mb-2 text-[13px] text-ink-3">{hint}</p>}
        </>
      )}
      {rows.length ? (
        <ol className="list-none space-y-1.5 p-0">
          {rows.map((id, i) => {
            const p = byId.get(id)!;
            return (
              <li key={id} className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-md border border-line px-3 py-2">
                <span className={cx("w-14 shrink-0 text-[12px] font-medium", i === 0 ? "text-ink" : "text-ink-3")}>{i === 0 ? "主模型" : `备用 ${i}`}</span>
                <span className="min-w-0 flex-1">
                  <span className="font-medium">{p.name}</span>
                  <span className="ml-2 font-mono text-[12px] text-ink-3">{p.model}</span>
                  {i === firstUsable && i > 0 && <span className="ml-2 rounded bg-mid/15 px-1.5 py-0.5 text-[12px] text-ink">正在接替</span>}
                </span>
                <StatusText s={statusOf(p, health.get(id))} />
                <span className="flex items-center">
                  <Button size="sm" variant="ghost" aria-label="上移" title="上移" disabled={i === 0} icon={<ArrowUp className="size-3.5" aria-hidden />} onClick={() => move(i, -1)} />
                  <Button size="sm" variant="ghost" aria-label="下移" title="下移" disabled={i === rows.length - 1} icon={<ArrowDown className="size-3.5" aria-hidden />} onClick={() => move(i, 1)} />
                  <Button size="sm" variant="ghost" aria-label="移除" title="从这个场景移除" icon={<X className="size-3.5" aria-hidden />} onClick={() => onChange(rows.filter((x) => x !== id))} />
                </span>
              </li>
            );
          })}
        </ol>
      ) : (
        <p className="text-[13px] text-ink-3">还没有指定模型。</p>
      )}
      {rows.length < AI_MAX_CHAIN && candidates.length > 0 && (
        <select
          aria-label={`给「${AI_SCENE_TEXT[scene]}」添加模型`}
          className="field mt-2 !w-auto !py-1 text-[13px]"
          value=""
          onChange={(e) => e.target.value && onChange([...rows, e.target.value])}
        >
          <option value="">{rows.length ? "＋ 添加备用模型" : "＋ 选择主模型"}</option>
          {candidates.map((p) => (
            <option key={p.id} value={p.id} disabled={!p.enabled}>
              {p.name}（{p.model}）{p.enabled ? (p.complete ? "" : " · 缺密钥") : " · 已停用"}
            </option>
          ))}
        </select>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ *
 * 模型配置列表
 * ------------------------------------------------------------------ */

type TestState = { busy: boolean; ok?: boolean; text?: string };

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url || "未填地址";
  }
}

function ProfileList({ view, presets, health, onChanged }: { view: AiSettingsView; presets: AiPresets; health: HealthMap; onChanged: (v: AiSettingsView) => void }) {
  const toast = useToast();
  const [editing, setEditing] = useState<AiProfileView | "new" | null>(null);
  const [deleting, setDeleting] = useState<AiProfileView | null>(null);
  const [tests, setTests] = useState<Record<string, TestState>>({});
  const usedBy = (id: string) =>
    AI_SCENES.flatMap((scene) => {
      const i = view.scenes[scene].indexOf(id);
      return i < 0 ? [] : [`${scene === "sentiment" ? "研判" : "报告"}${i === 0 ? "主模型" : `备用 ${i}`}`];
    });

  const run = async (fn: () => Promise<AiProfileMutation>, done: (r: AiProfileMutation) => string) => {
    try {
      const r = await fn();
      onChanged(r.ai);
      toast(done(r));
      return r;
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), "error");
      return null;
    }
  };
  const test = async (p: AiProfileView) => {
    setTests((t) => ({ ...t, [p.id]: { busy: true } }));
    try {
      const r = await api.post<AiTestResult>("/api/settings/ai/test", { profileId: p.id });
      setTests((t) => ({ ...t, [p.id]: { busy: false, ok: r.ok, text: r.ok ? `连接正常：${r.model}，响应 ${(r.ms / 1000).toFixed(1)} 秒` : `能连上，但返回内容不符合预期：${r.reply}` } }));
    } catch (err) {
      setTests((t) => ({ ...t, [p.id]: { busy: false, ok: false, text: err instanceof Error ? err.message : String(err) } }));
    }
  };
  const duplicate = async (p: AiProfileView) => {
    const r = await run(() => api.post<AiProfileMutation>(`/api/settings/ai/profiles/${encodeURIComponent(p.id)}/duplicate`), (x) => `已复制为「${x.ai.profiles.find((q) => q.id === x.profileId)?.name ?? ""}」，可以接着改模型`);
    const copy = r?.ai.profiles.find((q) => q.id === r.profileId);
    if (copy) setEditing(copy);
  };

  return (
    <Panel
      title="模型配置"
      actions={
        <Button size="sm" icon={<Plus className="size-3.5" aria-hidden />} disabled={view.profiles.length >= AI_MAX_PROFILES} onClick={() => setEditing("new")}>
          新增模型
        </Button>
      }
    >
      <p className="mb-3 text-[13px] leading-relaxed text-ink-2">
        可以保存多套模型（不同服务商、同一服务商的不同模型），在上面按场景排主模型和备用。主模型超时、连不上、限流、余额不足、返回内容解析不了时自动换下一个；连续失败 2 次（密钥无效、余额不足第一次就）冷却 5–10 分钟，期间直接用备用，到期后自动再试。
      </p>
      {view.profiles.length ? (
        <ul className="list-none divide-y divide-line rounded-md border border-line p-0">
          {view.profiles.map((p) => {
            const t = tests[p.id];
            const tags = usedBy(p.id);
            return (
              <li key={p.id} className="px-3 py-2.5">
                <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                  <Toggle checked={p.enabled} onChange={(v) => void run(() => api.put<AiProfileMutation>(`/api/settings/ai/profiles/${encodeURIComponent(p.id)}`, { enabled: v }), () => (v ? `已启用「${p.name}」` : `已停用「${p.name}」`))} label={`启用「${p.name}」`} />
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                      <span className="font-medium">{p.name}</span>
                      {tags.map((tag) => (
                        <span key={tag} className="rounded bg-sign-wash px-1.5 py-0.5 text-[12px]">
                          {tag}
                        </span>
                      ))}
                    </div>
                    <div className="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[12px] text-ink-3">
                      <span className="font-mono">{p.model || "未填模型"}</span>
                      <span>{hostOf(p.baseUrl)}</span>
                      <span>{p.hasApiKey ? `密钥 ${p.apiKeyMasked}` : "未填密钥"}</span>
                      <StatusText s={statusOf(p, health.get(p.id))} />
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center">
                    <Button size="sm" variant="ghost" busy={t?.busy} icon={<PlugZap className="size-3.5" aria-hidden />} onClick={() => void test(p)}>
                      测试
                    </Button>
                    <Button size="sm" variant="ghost" icon={<Pencil className="size-3.5" aria-hidden />} onClick={() => setEditing(p)}>
                      编辑
                    </Button>
                    <Button size="sm" variant="ghost" icon={<Copy className="size-3.5" aria-hidden />} disabled={view.profiles.length >= AI_MAX_PROFILES} onClick={() => void duplicate(p)}>
                      复制
                    </Button>
                    <Button size="sm" variant="ghost" icon={<Trash2 className="size-3.5" aria-hidden />} onClick={() => setDeleting(p)}>
                      删除
                    </Button>
                  </div>
                </div>
                {t && !t.busy && t.text && (
                  <p className={cx("mt-1.5 flex items-start gap-1.5 text-[13px]", t.ok ? "text-ink" : "text-high")}>
                    {t.ok ? <CircleCheck className="mt-0.5 size-3.5 shrink-0 text-ok" aria-hidden /> : <CircleX className="mt-0.5 size-3.5 shrink-0" aria-hidden />}
                    {t.text}
                  </p>
                )}
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="text-[13px] text-ink-3">还没有模型配置，点右上角「新增模型」。</p>
      )}

      {editing && (
        <ProfileDialog
          key={editing === "new" ? "new" : editing.id}
          profile={editing === "new" ? null : editing}
          presets={presets}
          onClose={() => setEditing(null)}
          onSaved={(r, created) => {
            onChanged(r.ai);
            toast(created ? "模型已添加" + (r.ai.scenes.sentiment.length === 1 && r.ai.scenes.sentiment[0] === r.profileId ? "，并设为舆情研判的主模型" : "，到上面「场景分配」里把它排进主模型或备用") : "模型配置已保存");
            setEditing(null);
          }}
        />
      )}

      <Dialog
        open={Boolean(deleting)}
        onClose={() => setDeleting(null)}
        title={`删除模型配置「${deleting?.name ?? ""}」？`}
        footer={
          <>
            <Button variant="ghost" onClick={() => setDeleting(null)}>
              取消
            </Button>
            <Button
              variant="danger"
              onClick={() => {
                const p = deleting!;
                setDeleting(null);
                void run(
                  () => api.del<AiProfileMutation>(`/api/settings/ai/profiles/${encodeURIComponent(p.id)}`),
                  (r) => `已删除「${p.name}」${r.removedFrom.length ? `，并从「${r.removedFrom.map((s) => AI_SCENE_TEXT[s]).join("」「")}」里移除` : ""}`,
                );
              }}
            >
              删除
            </Button>
          </>
        }
      >
        {deleting && <DeleteNote p={deleting} view={view} usedBy={usedBy(deleting.id)} />}
      </Dialog>
    </Panel>
  );
}

function DeleteNote({ p, view, usedBy }: { p: AiProfileView; view: AiSettingsView; usedBy: string[] }) {
  const left = view.scenes.sentiment.filter((id) => id !== p.id).map((id) => view.profiles.find((q) => q.id === id)).filter((q) => q?.enabled && q.complete);
  return (
    <div className="space-y-2 text-[14px] text-ink-2">
      {usedBy.length ? <p>它正在作为「{usedBy.join("」「")}」使用，删除后会从场景里一并移除。</p> : <p>它没有被任何场景使用。</p>}
      {view.scenes.sentiment.includes(p.id) && !left.length && (
        <p className="flex items-start gap-1.5 text-high">
          <TriangleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
          删除后舆情研判没有可用的模型，AI 研判会暂停，直到重新指定。
        </p>
      )}
      <p className="text-[13px] text-ink-3">历史研判结果和用量统计不受影响。</p>
    </div>
  );
}

/* ------------------------------------------------------------------ *
 * 新增 / 编辑一套模型
 * ------------------------------------------------------------------ */

type ProfileForm = {
  name: string;
  preset: string;
  baseUrl: string;
  model: string;
  apiKey: string;
  clearApiKey: boolean;
  jsonMode: boolean;
  extraBody: string;
  extraHeaders: string;
  temperature: number;
  timeoutSec: number;
};

function ProfileDialog({ profile, presets, onClose, onSaved }: { profile: AiProfileView | null; presets: AiPresets; onClose: () => void; onSaved: (r: AiProfileMutation, created: boolean) => void }) {
  const deepseek = presets.deepseek!;
  const [form, setForm] = useState<ProfileForm>(() =>
    profile
      ? { name: profile.name, preset: profile.preset in presets ? profile.preset : "custom", baseUrl: profile.baseUrl, model: profile.model, apiKey: "", clearApiKey: false, jsonMode: profile.jsonMode, extraBody: profile.extraBody, extraHeaders: profile.extraHeaders, temperature: profile.temperature, timeoutSec: profile.timeoutSec }
      : { name: "", preset: "deepseek", baseUrl: deepseek.baseUrl, model: deepseek.model, apiKey: "", clearApiKey: false, jsonMode: deepseek.jsonMode, extraBody: deepseek.extraBody, extraHeaders: "", temperature: 0, timeoutSec: 90 },
  );
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<{ ok: boolean; text: string } | null>(null);
  const set = <K extends keyof ProfileForm>(k: K, v: ProfileForm[K]) => setForm((f) => ({ ...f, [k]: v }));
  const preset = presets[form.preset] ?? presets.custom!;

  const choosePreset = (key: string) => {
    const p = presets[key];
    if (!p) return;
    setForm((f) => ({ ...f, preset: key, baseUrl: p.baseUrl || (key === "custom" ? "" : f.baseUrl), model: p.model || (key === "custom" ? "" : f.model), extraBody: p.extraBody, jsonMode: p.jsonMode }));
  };
  // 密钥留空表示不修改
  const body = () => {
    const { apiKey, clearApiKey, ...rest } = form;
    return { ...rest, ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}), ...(clearApiKey && !apiKey.trim() ? { clearApiKey: true } : {}) };
  };

  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      const r = profile
        ? await api.put<AiProfileMutation>(`/api/settings/ai/profiles/${encodeURIComponent(profile.id)}`, body())
        : await api.post<AiProfileMutation>("/api/settings/ai/profiles", body());
      onSaved(r, !profile);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const test = async () => {
    setTesting(true);
    setTestResult(null);
    try {
      const r = await api.post<AiTestResult>("/api/settings/ai/test", { profileId: profile?.id ?? null, profile: body() });
      setTestResult({ ok: r.ok, text: r.ok ? `连接正常：${r.model}，响应 ${(r.ms / 1000).toFixed(1)} 秒（用的是表单里的参数，还没保存）` : `能连上，但返回内容不符合预期：${r.reply}` });
    } catch (err) {
      setTestResult({ ok: false, text: err instanceof Error ? err.message : String(err) });
    } finally {
      setTesting(false);
    }
  };

  return (
    <Dialog
      open
      onClose={onClose}
      width={680}
      title={profile ? `编辑「${profile.name}」` : "新增模型"}
      footer={
        <>
          <Button busy={testing} icon={<PlugZap className="size-4" aria-hidden />} onClick={() => void test()}>
            测试连接
          </Button>
          <Button variant="ghost" onClick={onClose}>
            取消
          </Button>
          <Button variant="primary" busy={saving} onClick={() => void save()}>
            保存
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="名称" hint="起个好认的名字，例如「DeepSeek 极速」「通义千问备用」">
            <input className="field" value={form.name} maxLength={40} onChange={(e) => set("name", e.target.value)} placeholder="留空按服务商和模型自动起名" />
          </Field>
          <Field label="服务商" hint={preset.hint}>
            <select className="field" value={form.preset} onChange={(e) => choosePreset(e.target.value)}>
              {Object.entries(presets).map(([k, p]) => (
                <option key={k} value={k}>
                  {p.label}
                </option>
              ))}
            </select>
          </Field>
          <Field label="接口地址" hint="OpenAI 兼容的地址，不要带 /chat/completions">
            <input className="field" value={form.baseUrl} onChange={(e) => set("baseUrl", e.target.value)} placeholder="https://api.deepseek.com" />
          </Field>
          <Field label="模型">
            <input className="field" value={form.model} onChange={(e) => set("model", e.target.value)} placeholder="deepseek-flash" />
          </Field>
          <Field label="密钥" hint={profile?.hasApiKey ? `已保存：${profile.apiKeyMasked}。留空表示不修改。` : "本地模型（如 Ollama）可以不填。"}>
            <input
              className="field"
              type="password"
              autoComplete="off"
              value={form.apiKey}
              onChange={(e) => set("apiKey", e.target.value)}
              placeholder={profile?.hasApiKey ? "不修改请留空" : "sk-..."}
            />
          </Field>
          {profile?.hasApiKey && (
            <label className="flex items-center gap-2 text-[13px] sm:pt-7">
              <input type="checkbox" className="size-4 accent-[var(--c-btn)]" checked={form.clearApiKey} disabled={Boolean(form.apiKey.trim())} onChange={(e) => set("clearApiKey", e.target.checked)} />
              清除已保存的密钥
            </label>
          )}
        </div>
        <details className="rounded-md border border-line px-3 py-2">
          <summary className="cursor-pointer text-[13px] font-medium text-ink-2">高级参数</summary>
          <div className="mt-3 grid gap-4 pb-1 sm:grid-cols-2">
            <Field label="超时（秒）" hint="超过这个时间没返回就换备用模型">
              <input type="number" min={10} max={600} className="field" value={form.timeoutSec} onChange={(e) => set("timeoutSec", Number(e.target.value))} />
            </Field>
            <Field label="温度" hint="0 最稳定，打分口径最一致">
              <input type="number" min={0} max={2} step={0.1} className="field" value={form.temperature} onChange={(e) => set("temperature", Number(e.target.value))} />
            </Field>
            <label className="flex items-center gap-3">
              <Toggle checked={form.jsonMode} onChange={(v) => set("jsonMode", v)} label="JSON 输出模式" />
              JSON 输出模式
            </label>
            <Field label="额外请求参数（JSON）" hint="原样合并进请求体。DeepSeek 默认用它关闭思考模式，打分又快又便宜。" className="sm:col-span-2">
              <textarea className="field font-mono text-[13px]" rows={2} value={form.extraBody} onChange={(e) => set("extraBody", e.target.value)} placeholder='{"thinking":{"type":"disabled"}}' />
            </Field>
            <Field label="额外请求头（JSON）" hint="原样合并进 HTTP 请求头（如 OpenCode Go 所需的 x-opencode-session）。" className="sm:col-span-2">
              <textarea className="field font-mono text-[13px]" rows={2} value={form.extraHeaders} onChange={(e) => set("extraHeaders", e.target.value)} placeholder='{"x-opencode-session":"yuqing-monitor"}' />
            </Field>
          </div>
        </details>
        {error && <ErrorNote message={error} />}
        {testResult && (
          <p className={cx("flex items-start gap-2 text-[14px]", testResult.ok ? "text-ink" : "text-high")}>
            {testResult.ok ? <CircleCheck className="mt-0.5 size-4 shrink-0 text-ok" aria-hidden /> : <CircleX className="mt-0.5 size-4 shrink-0" aria-hidden />}
            {testResult.text}
          </p>
        )}
      </div>
    </Dialog>
  );
}
