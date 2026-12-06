/**
 * 系统设置 → 推送与预警：定时生成简报（日报 / 周报、汇总 / 每个项目）、实时预警规则（Cookie 失效、信息源连续失败、
 * 采集器离线），以及两者共用的推送渠道（企业微信、钉钉、飞书群机器人，自定义 Webhook）。
 */
import { useEffect, useState } from "react";
import { CircleAlert, CircleCheck, Pencil, Plus, Send, Siren, Trash2, TriangleAlert } from "lucide-react";
import type { AlertRules, AlertsResponse, AlertView, BriefChannelType, BriefChannelView, BriefPeriod, BriefPushResult, BriefSchedule } from "../../../shared/types.ts";
import { BRIEF_CHANNEL_TEXT } from "../../../shared/types.ts";
import { api } from "../lib/api.ts";
import { useApi } from "../lib/hooks.ts";
import { fmtAgo, fmtTime } from "../lib/format.ts";
import { Button, Dialog, ErrorNote, Field, Panel, Spinner, Toggle, cx, useToast } from "../ui.tsx";
import { useProjects } from "../App.tsx";

const HOURS = Array.from({ length: 24 }, (_, h) => h);
const WEEKDAYS = ["周一", "周二", "周三", "周四", "周五", "周六", "周日"];

export function BriefSettingsSection() {
  // 渠道勾选「系统预警」后，预警面板里的「接收渠道」要跟着变
  const [version, setVersion] = useState(0);
  return (
    <div className="space-y-6">
      <ScheduleForm />
      <AlertsPanel version={version} />
      <Channels onChanged={() => setVersion((v) => v + 1)} />
    </div>
  );
}

/* ------------------------------------------------------------------ *
 * 实时预警
 * ------------------------------------------------------------------ */

const LEVEL_ICON = { critical: { icon: TriangleAlert, color: "text-high", text: "预警" }, warning: { icon: CircleAlert, color: "text-mid", text: "提醒" } } as const;

function NumberInput({ value, onChange, min, max, label }: { value: number; onChange: (n: number) => void; min: number; max: number; label: string }) {
  return (
    <input
      type="number"
      aria-label={label}
      min={min}
      max={max}
      className="field !w-16 !px-2 !py-0.5 text-center tnum"
      value={value}
      onChange={(e) => onChange(Number(e.target.value))}
    />
  );
}

function AlertRow({ a }: { a: AlertView }) {
  const meta = LEVEL_ICON[a.level];
  const Icon = a.status === "open" ? meta.icon : CircleCheck;
  return (
    <li className="flex gap-2.5 px-4 py-2.5">
      <Icon className={cx("mt-0.5 size-4 shrink-0", a.status === "open" ? meta.color : "text-ok")} aria-label={a.status === "open" ? meta.text : "已恢复"} />
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-baseline gap-x-3">
          <a href={`#${a.path}`} className="font-medium text-ink no-underline hover:underline">
            {a.title}
          </a>
          <span className="text-[12px] text-ink-3">
            {a.status === "open" ? `${fmtAgo(a.openedAt)}开始` : `${fmtTime(a.openedAt)} 开始，${fmtAgo(a.resolvedAt)}恢复`}
            {a.notifyCount > 0 ? ` · 已推送 ${a.notifyCount} 次` : " · 没有推送（还没有接收预警的渠道）"}
          </span>
        </div>
        {a.status === "open" && <p className="mt-0.5 text-[13px] leading-relaxed text-ink-2">{a.detail}</p>}
      </div>
    </li>
  );
}

function AlertsPanel({ version }: { version: number }) {
  const toast = useToast();
  const { data, error, reload } = useApi<AlertsResponse>("/api/alerts", { refreshMs: 30_000 });
  const [rules, setRules] = useState<AlertRules | null>(null);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  useEffect(() => {
    if (data && !rules) setRules(data.rules);
  }, [data, rules]);
  useEffect(() => {
    if (version) void reload();
  }, [version, reload]);
  if (!data || !rules) return <Panel title="实时预警">{error ? <ErrorNote message={error} onRetry={() => void reload()} /> : <Spinner />}</Panel>;

  const save = async () => {
    setSaving(true);
    try {
      setRules(await api.put<AlertRules>("/api/settings/alerts", rules));
      toast("预警规则已保存，已按新规则检查一遍");
      void reload();
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setSaving(false);
    }
  };
  const test = async () => {
    setTesting(true);
    try {
      const r = await api.post<{ results: { channelName: string; ok: boolean; error: string | null }[] }>("/api/alerts/test");
      const failed = r.results.filter((x) => !x.ok);
      if (failed.length) toast(`${failed.length} 个渠道发送失败：${failed.map((f) => `${f.channelName}（${f.error}）`).join("；")}`, "error");
      else toast(`测试预警已发到 ${r.results.map((x) => x.channelName).join("、")}`);
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setTesting(false);
    }
  };
  const setPart = <K extends "weibo" | "sources" | "collector">(k: K, patch: Partial<AlertRules[K]>) => setRules({ ...rules, [k]: { ...rules[k], ...patch } });

  return (
    <Panel
      title={
        <h2 id="alerts" className="flex items-center gap-2 text-[15px] font-semibold">
          <Siren className="size-4 text-ink-2" aria-hidden />
          实时预警
        </h2>
      }
      actions={
        <span className="text-[13px] text-ink-2">
          {data.channels.length ? `推送到：${data.channels.map((c) => c.name).join("、")}` : <span className="text-mid">还没有接收预警的渠道</span>}
        </span>
      }
    >
      <div className="space-y-4 text-[14px]">
        <p className="text-ink-2">系统出问题时立即推送到勾选了「系统预警」的渠道，不用打开后台才发现。每 30 秒检查一次；同一个问题只推送一次，恢复后再通知。</p>
        <div className="space-y-3">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
            <Toggle checked={rules.weibo.enabled} onChange={(v) => setPart("weibo", { enabled: v })} label="微博 Cookie 失效时预警" />
            <span className="font-medium">微博 Cookie 失效</span>
            <span className="text-ink-2">测试或采集时发现就推送；到期前</span>
            <NumberInput value={rules.weibo.expiringDays} min={0} max={30} onChange={(n) => setPart("weibo", { expiringDays: n })} label="到期前几天提醒" />
            <span className="text-ink-2">天提醒（0 = 不提醒）</span>
          </div>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
            <Toggle checked={rules.sources.enabled} onChange={(v) => setPart("sources", { enabled: v })} label="信息源连续失败时预警" />
            <span className="font-medium">信息源连续报错</span>
            <span className="text-ink-2">同一个信息源连续失败</span>
            <NumberInput value={rules.sources.streak} min={1} max={50} onChange={(n) => setPart("sources", { streak: n })} label="连续失败几次" />
            <span className="text-ink-2">次（搜索型信息源每个项目每轮采集算一次）</span>
          </div>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
            <Toggle checked={rules.collector.enabled} onChange={(v) => setPart("collector", { enabled: v })} label="本机采集器离线时预警" />
            <span className="font-medium">本机采集器离线</span>
            <span className="text-ink-2">超过</span>
            <NumberInput value={rules.collector.minutes} min={10} max={1440} onChange={(n) => setPart("collector", { minutes: n })} label="多少分钟没有心跳算离线" />
            <span className="text-ink-2">分钟没有心跳</span>
            <label className="ml-1 inline-flex items-center gap-1.5 text-ink-2">
              <input type="checkbox" className="size-4 accent-[var(--c-btn)]" checked={rules.collector.sites} onChange={(e) => setPart("collector", { sites: e.target.checked })} />
              采集器上的平台（抖音、小红书、黑猫投诉、携程）登录失效或出现验证码也提醒
            </label>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-x-5 gap-y-2 border-t border-line pt-3 text-ink-2">
          <label className="inline-flex items-center gap-1.5">
            <input type="checkbox" className="size-4 accent-[var(--c-btn)]" checked={rules.notifyRecovery} onChange={(e) => setRules({ ...rules, notifyRecovery: e.target.checked })} />
            恢复时也通知
          </label>
          <span className="inline-flex items-center gap-1.5">
            问题没解决时，每
            <NumberInput value={rules.repeatHours} min={0} max={168} onChange={(n) => setRules({ ...rules, repeatHours: n })} label="每隔几小时再提醒" />
            小时再提醒一次（0 = 只提醒一次）
          </span>
        </div>
        {!data.channels.length && (
          <p className="flex items-start gap-2 rounded-md border border-mid/50 bg-mid/8 px-3 py-2 text-[13px]">
            <TriangleAlert className="mt-0.5 size-4 shrink-0 text-mid" aria-hidden />
            还没有渠道接收系统预警：在下面的推送渠道里编辑或添加渠道，勾选「系统预警」。在那之前出现的预警也会记在这里，加了渠道后补发。
          </p>
        )}
        <div className="flex flex-wrap gap-2">
          <Button variant="primary" busy={saving} onClick={() => void save()}>
            保存
          </Button>
          <Button busy={testing} disabled={!data.channels.length} icon={<Send className="size-4" aria-hidden />} onClick={() => void test()}>
            发送测试预警
          </Button>
        </div>
      </div>
      <div className="-mx-4 mt-5 -mb-4 border-t border-line">
        <h3 className="px-4 pt-3 pb-1 text-[13px] font-medium text-ink-2">
          当前预警{data.open.length > 0 && <span className="tnum text-high">（{data.open.length}）</span>}
        </h3>
        {data.open.length ? (
          <ul className="list-none divide-y divide-line p-0">
            {data.open.map((a) => (
              <AlertRow key={a.id} a={a} />
            ))}
          </ul>
        ) : (
          <p className="flex items-center gap-2 px-4 pb-3 text-[13px] text-ink-2">
            <CircleCheck className="size-4 text-ok" aria-hidden />
            一切正常，没有未恢复的预警。
          </p>
        )}
        {data.recent.length > 0 && (
          <details className="border-t border-line">
            <summary className="cursor-pointer px-4 py-2.5 text-[13px] text-ink-2">最近 7 天已恢复的预警（{data.recent.length}）</summary>
            <ul className="list-none divide-y divide-line border-t border-line p-0">
              {data.recent.map((a) => (
                <AlertRow key={a.id} a={a} />
              ))}
            </ul>
          </details>
        )}
      </div>
    </Panel>
  );
}

function ScheduleForm() {
  const toast = useToast();
  const { data, error, reload } = useApi<BriefSchedule>("/api/settings/brief");
  const [form, setForm] = useState<BriefSchedule | null>(null);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  useEffect(() => {
    if (data) setForm(data);
  }, [data]);
  if (!form) return error ? <ErrorNote message={error} onRetry={() => void reload()} /> : <Spinner />;

  const save = async () => {
    setSaving(true);
    setFormError(null);
    try {
      setForm(await api.put<BriefSchedule>("/api/settings/brief", form));
      toast("简报设置已保存");
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };
  const hourSelect = (value: number, onChange: (h: number) => void, label: string) => (
    <select aria-label={label} className="field !w-auto !py-1" value={value} onChange={(e) => onChange(Number(e.target.value))}>
      {HOURS.map((h) => (
        <option key={h} value={h}>
          {String(h).padStart(2, "0")}:00
        </option>
      ))}
    </select>
  );

  return (
    <Panel title="定时生成">
      <div className="space-y-4 text-[14px]">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <Toggle checked={form.daily.enabled} onChange={(v) => setForm({ ...form, daily: { ...form.daily, enabled: v } })} label="定时生成日报" />
          <span className="w-10 font-medium">日报</span>
          <span className="text-ink-2">每天</span>
          {hourSelect(form.daily.hour, (h) => setForm({ ...form, daily: { ...form.daily, hour: h } }), "日报生成时间")}
          <span className="text-ink-2">生成前一天的日报</span>
        </div>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <Toggle checked={form.weekly.enabled} onChange={(v) => setForm({ ...form, weekly: { ...form.weekly, enabled: v } })} label="定时生成周报" />
          <span className="w-10 font-medium">周报</span>
          <span className="text-ink-2">每周</span>
          <select aria-label="周报在星期几生成" className="field !w-auto !py-1" value={form.weekly.weekday} onChange={(e) => setForm({ ...form, weekly: { ...form.weekly, weekday: Number(e.target.value) } })}>
            {WEEKDAYS.map((w, i) => (
              <option key={w} value={i + 1}>
                {w}
              </option>
            ))}
          </select>
          {hourSelect(form.weekly.hour, (h) => setForm({ ...form, weekly: { ...form.weekly, hour: h } }), "周报生成时间")}
          <span className="text-ink-2">生成截至前一天的 7 天周报</span>
        </div>
        <div className="border-t border-line pt-4">
        <fieldset className="space-y-2">
          <legend className="mb-2 text-[13px] font-medium">定时生成哪些简报</legend>
          <label className="flex items-start gap-2.5">
            <input type="checkbox" className="mt-1 size-4 accent-[var(--c-btn)]" checked={form.overview} onChange={(e) => setForm({ ...form, overview: e.target.checked })} />
            <span>
              全部项目的汇总简报
              <span className="block text-[13px] text-ink-3">各景区的声量变化、负面事件和槽点放在一份里，适合发给管理层。</span>
            </span>
          </label>
          <label className="flex items-start gap-2.5">
            <input type="checkbox" className="mt-1 size-4 accent-[var(--c-btn)]" checked={form.projects} onChange={(e) => setForm({ ...form, projects: e.target.checked })} />
            <span>
              每个启用的项目各一份
              <span className="block text-[13px] text-ink-3">适合发给各景区的负责人。项目多时每次会多调用几次 AI。</span>
            </span>
          </label>
        </fieldset>
        </div>
        <Field label="系统访问地址" hint="推送消息里「查看完整简报」的链接用：填同事在浏览器里打开本系统的地址。留空则群消息里不带链接。" className="border-t border-line pt-4">
          <div className="flex flex-wrap gap-2">
            <input className="field max-w-[28em] flex-1" value={form.siteUrl} placeholder="http://10.0.0.8:8788" onChange={(e) => setForm({ ...form, siteUrl: e.target.value })} />
            <Button onClick={() => setForm({ ...form, siteUrl: window.location.origin })}>填入当前地址</Button>
          </div>
        </Field>
        <p className="text-[13px] leading-relaxed text-ink-3">到点时如果统计区间里还有内容在等 AI 研判，会再等最多 30 分钟，让数字更完整。生成后按下面各渠道的推送规则自动推送；没有配置渠道时只生成，可以在「舆情简报」里查看。</p>
        {formError && <ErrorNote message={formError} />}
        <Button variant="primary" busy={saving} onClick={() => void save()}>
          保存
        </Button>
      </div>
    </Panel>
  );
}

const TYPE_HINT: Record<BriefChannelType, string> = {
  wecom: "在企业微信群聊右上角「…」→「消息推送」（群机器人）→ 添加，复制 Webhook 地址。消息不超过 4096 字节，系统会自动精简。",
  dingtalk: "群设置 →「机器人」→ 添加机器人 →「自定义」。安全设置建议选「加签」，把 SEC 开头的密钥填到下面；如果用「自定义关键词」，请添加「舆情」。",
  feishu: "群设置 →「群机器人」→ 添加机器人 →「自定义机器人」。开启「签名校验」时把密钥填到下面；如果设置了关键词，请添加「舆情」。",
  webhook: "系统会 POST 完整的简报 JSON（和开放接口的简报格式相同，event = brief.ready）。填了签名密钥时，请求头 X-Yuqing-Signature 为 sha256=HMAC-SHA256(密钥, 请求体)。",
};

function describe(ch: BriefChannelView, projectName: (id: number) => string): string {
  const periods = ch.periods.map((p) => (p === "daily" ? "日报" : "周报")).join("、");
  const scopes = [
    ch.includeOverview ? "汇总简报" : null,
    ch.projects === "all" ? "全部项目的简报" : Array.isArray(ch.projects) && ch.projects.length ? `${ch.projects.map(projectName).join("、")}的简报` : null,
  ].filter(Boolean);
  const briefs = periods && scopes.length ? `${periods} · ${scopes.join(" + ")}` : "";
  return [briefs, ch.alerts ? "系统预警" : ""].filter(Boolean).join("；") || "–";
}

function Channels({ onChanged }: { onChanged: () => void }) {
  const toast = useToast();
  const { projects } = useProjects();
  const list = useApi<BriefChannelView[]>("/api/brief-channels");
  const [editing, setEditing] = useState<BriefChannelView | "new" | null>(null);
  const [removing, setRemoving] = useState<BriefChannelView | null>(null);
  const [testing, setTesting] = useState<number | null>(null);
  const projectName = (id: number) => projects.find((p) => p.id === id)?.name ?? `#${id}`;

  const test = async (ch: BriefChannelView) => {
    setTesting(ch.id);
    try {
      const r = await api.post<BriefPushResult>(`/api/brief-channels/${ch.id}/test`);
      if (r.ok) toast(`测试消息已发到「${ch.name}」，去群里看看`);
      else toast(`发送失败：${r.error}`, "error");
      void list.reload();
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setTesting(null);
    }
  };
  const remove = async (ch: BriefChannelView) => {
    await api.del(`/api/brief-channels/${ch.id}`);
    setRemoving(null);
    toast("渠道已删除");
    void list.reload();
    onChanged();
  };

  return (
    <Panel
      title="推送渠道"
      bodyClass="p-0"
      actions={
        <Button size="sm" variant="primary" icon={<Plus className="size-3.5" aria-hidden />} onClick={() => setEditing("new")}>
          添加渠道
        </Button>
      }
    >
      {!list.data ? (
        <div className="p-4">{list.error ? <ErrorNote message={list.error} /> : <Spinner />}</div>
      ) : !list.data.length ? (
        <p className="px-4 py-4 text-[14px] text-ink-2">还没有推送渠道。添加企业微信、钉钉或飞书群机器人后，定时生成的简报会自动发到群里；自家平台可以用自定义 Webhook 接收完整的简报数据。</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[760px] text-[14px]">
            <thead className="bg-sunken text-left text-[13px] text-ink-2">
              <tr>
                <th className="px-4 py-2 font-medium">名称</th>
                <th className="px-3 py-2 font-medium">推送内容</th>
                <th className="px-3 py-2 font-medium">最近推送</th>
                <th className="px-3 py-2" />
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {list.data.map((ch) => (
                <tr key={ch.id} className={cx("align-top", !ch.enabled && "text-ink-3")}>
                  <td className="px-4 py-2.5">
                    <span className="font-medium">{ch.name}</span>
                    {!ch.enabled && <span className="ml-2 text-[12px]">已停用</span>}
                    <div className="text-[12px] text-ink-3">
                      {BRIEF_CHANNEL_TEXT[ch.type]}
                      {ch.hasSecret ? " · 已加签" : ""}
                    </div>
                  </td>
                  <td className="px-3 py-2.5 text-[13px]">{describe(ch, projectName)}</td>
                  <td className="px-3 py-2.5 text-[13px]">
                    {ch.lastAt === null ? (
                      <span className="text-ink-3">还没推送过</span>
                    ) : ch.lastOk ? (
                      <span className="inline-flex items-center gap-1">
                        <CircleCheck className="size-3.5 text-ok" aria-hidden />
                        成功 · {fmtAgo(ch.lastAt)}
                      </span>
                    ) : (
                      <span className="inline-flex items-start gap-1 text-high">
                        <TriangleAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden />
                        <span>
                          失败 · {fmtAgo(ch.lastAt)}
                          <span className="block text-[12px]">{ch.lastError}</span>
                        </span>
                      </span>
                    )}
                  </td>
                  <td className="px-3 py-2.5 text-right whitespace-nowrap">
                    <Button size="sm" variant="ghost" busy={testing === ch.id} disabled={!ch.enabled} icon={<Send className="size-3.5" aria-hidden />} onClick={() => void test(ch)}>
                      测试
                    </Button>
                    <Button size="sm" variant="ghost" icon={<Pencil className="size-3.5" aria-hidden />} onClick={() => setEditing(ch)}>
                      编辑
                    </Button>
                    <Button size="sm" variant="ghost" aria-label={`删除 ${ch.name}`} icon={<Trash2 className="size-3.5" aria-hidden />} onClick={() => setRemoving(ch)} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <ChannelDialog
        channel={editing}
        onClose={() => setEditing(null)}
        onSaved={() => {
          setEditing(null);
          void list.reload();
          onChanged();
        }}
      />
      <Dialog
        open={Boolean(removing)}
        onClose={() => setRemoving(null)}
        title="删除推送渠道"
        footer={
          <>
            <Button variant="ghost" onClick={() => setRemoving(null)}>
              取消
            </Button>
            <Button variant="danger" icon={<Trash2 className="size-4" aria-hidden />} onClick={() => removing && void remove(removing)}>
              删除
            </Button>
          </>
        }
      >
        <p>删除「{removing?.name}」？之后的简报不会再推送到这里。</p>
      </Dialog>
    </Panel>
  );
}

type Form = {
  name: string;
  type: BriefChannelType;
  url: string;
  secret: string;
  enabled: boolean;
  periods: BriefPeriod[];
  includeOverview: boolean;
  projectsMode: "none" | "all" | "some";
  projectIds: number[];
  alerts: boolean;
};

function toForm(ch: BriefChannelView | null): Form {
  return {
    name: ch?.name ?? "",
    type: ch?.type ?? "wecom",
    url: "",
    secret: "",
    enabled: ch?.enabled ?? true,
    periods: ch?.periods ?? ["daily", "weekly"],
    includeOverview: ch?.includeOverview ?? true,
    projectsMode: !ch || ch.projects === "none" ? "none" : ch.projects === "all" ? "all" : "some",
    projectIds: ch && Array.isArray(ch.projects) ? ch.projects : [],
    alerts: ch?.alerts ?? false,
  };
}

function ChannelDialog({ channel, onClose, onSaved }: { channel: BriefChannelView | "new" | null; onClose: () => void; onSaved: () => void }) {
  const toast = useToast();
  const { projects } = useProjects();
  const existing = channel && channel !== "new" ? channel : null;
  const [form, setForm] = useState<Form>(() => toForm(existing));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!channel) return;
    setForm(toForm(channel === "new" ? null : channel));
    setError(null);
  }, [channel]);
  const set = <K extends keyof Form>(k: K, v: Form[K]) => setForm((f) => ({ ...f, [k]: v }));
  const togglePeriod = (p: BriefPeriod, on: boolean) => set("periods", on ? [...new Set([...form.periods, p])] : form.periods.filter((x) => x !== p));
  const toggleProject = (id: number, on: boolean) => set("projectIds", on ? [...new Set([...form.projectIds, id])] : form.projectIds.filter((x) => x !== id));

  const save = async () => {
    setBusy(true);
    setError(null);
    const payload = {
      name: form.name,
      type: form.type,
      ...(form.url.trim() ? { url: form.url.trim() } : {}),
      ...(form.secret.trim() ? { secret: form.secret.trim() } : {}),
      enabled: form.enabled,
      periods: form.periods,
      includeOverview: form.includeOverview,
      projects: form.projectsMode === "some" ? form.projectIds : form.projectsMode,
      alerts: form.alerts,
    };
    try {
      if (existing) await api.put(`/api/brief-channels/${existing.id}`, payload);
      else await api.post("/api/brief-channels", payload);
      toast(existing ? "渠道已保存" : "渠道已添加，可以点「测试」发一条测试消息");
      onSaved();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open={Boolean(channel)}
      onClose={onClose}
      title={existing ? `编辑渠道：${existing.name}` : "添加推送渠道"}
      width={580}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            取消
          </Button>
          <Button variant="primary" busy={busy} onClick={() => void save()}>
            保存
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="名称">
            <input className="field" value={form.name} onChange={(e) => set("name", e.target.value)} placeholder="例如：管理层群" />
          </Field>
          <Field label="推送方式">
            <select className="field" value={form.type} onChange={(e) => set("type", e.target.value as BriefChannelType)}>
              {(Object.keys(BRIEF_CHANNEL_TEXT) as BriefChannelType[]).map((t) => (
                <option key={t} value={t}>
                  {BRIEF_CHANNEL_TEXT[t]}
                </option>
              ))}
            </select>
          </Field>
        </div>
        <p className="rounded-md bg-sunken px-3 py-2 text-[13px] leading-relaxed text-ink-2">{TYPE_HINT[form.type]}</p>
        <Field label="Webhook 地址" hint={existing ? `已保存：${existing.urlMasked}。不修改请留空。` : undefined}>
          <input className="field font-mono text-[13px]" value={form.url} onChange={(e) => set("url", e.target.value)} autoComplete="off" spellCheck={false} placeholder={existing ? "不修改请留空" : "https://..."} />
        </Field>
        {form.type !== "wecom" && (
          <Field label={form.type === "webhook" ? "签名密钥（可选）" : "加签密钥（可选）"} hint={existing?.hasSecret ? "已保存。不修改请留空，填「-」清除。" : "机器人没有开启加签时留空。"}>
            <input className="field font-mono text-[13px]" type="password" value={form.secret} onChange={(e) => set("secret", e.target.value)} autoComplete="off" placeholder={existing?.hasSecret ? "不修改请留空" : form.type === "dingtalk" ? "SEC..." : ""} />
          </Field>
        )}
        <div className="border-t border-line pt-4">
        <fieldset className="space-y-2.5">
          <legend className="mb-1 text-[13px] font-medium">推送哪些内容</legend>
          <label className="flex items-start gap-2 text-[14px]">
            <input type="checkbox" className="mt-1 size-4 accent-[var(--c-btn)]" checked={form.alerts} onChange={(e) => set("alerts", e.target.checked)} />
            <span>
              系统预警
              <span className="block text-[12px] text-ink-3">微博 Cookie 失效、信息源连续报错、本机采集器离线时实时推送，适合发到运维或负责采集的同事的群</span>
            </span>
          </label>
          <span className="block pt-1 text-[13px] text-ink-2">简报</span>
          <div className="flex flex-wrap gap-4 text-[14px]">
            {(["daily", "weekly"] as BriefPeriod[]).map((p) => (
              <label key={p} className="flex items-center gap-2">
                <input type="checkbox" className="size-4 accent-[var(--c-btn)]" checked={form.periods.includes(p)} onChange={(e) => togglePeriod(p, e.target.checked)} />
                {p === "daily" ? "日报" : "周报"}
              </label>
            ))}
          </div>
          <label className="flex items-center gap-2 text-[14px]">
            <input type="checkbox" className="size-4 accent-[var(--c-btn)]" checked={form.includeOverview} onChange={(e) => set("includeOverview", e.target.checked)} />
            全部项目的汇总简报
          </label>
          <div className="text-[14px]">
            <span className="mr-3 text-ink-2">项目简报</span>
            {(
              [
                ["none", "不推送"],
                ["all", "全部项目"],
                ["some", "指定项目"],
              ] as const
            ).map(([v, label]) => (
              <label key={v} className="mr-4 inline-flex items-center gap-1.5">
                <input type="radio" name="projectsMode" className="accent-[var(--c-btn)]" checked={form.projectsMode === v} onChange={() => set("projectsMode", v)} />
                {label}
              </label>
            ))}
          </div>
          {form.projectsMode === "some" && (
            <div className="grid max-h-44 grid-cols-2 gap-1 overflow-y-auto rounded-md border border-line p-2 text-[13px] sm:grid-cols-3">
              {projects.map((p) => (
                <label key={p.id} className="flex items-center gap-2 rounded px-1.5 py-1 hover:bg-sunken">
                  <input type="checkbox" className="size-4 accent-[var(--c-btn)]" checked={form.projectIds.includes(p.id)} onChange={(e) => toggleProject(p.id, e.target.checked)} />
                  <span className="truncate">{p.name}</span>
                </label>
              ))}
            </div>
          )}
          <p className="text-[12px] text-ink-3">项目简报需要在上面开启「每个启用的项目各一份」才会定时生成；手动生成的简报可以在简报页里选择渠道推送。</p>
        </fieldset>
        </div>
        <label className="flex items-center gap-3 border-t border-line pt-4 text-[14px]">
          <Toggle checked={form.enabled} onChange={(v) => set("enabled", v)} label="启用这个渠道" />
          启用
        </label>
        {error && <ErrorNote message={error} />}
      </div>
    </Dialog>
  );
}
