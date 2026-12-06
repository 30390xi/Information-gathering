import { useEffect, useState } from "react";
import { CircleCheck, CircleX, Info, PlugZap, TriangleAlert } from "lucide-react";
import type { AiSettingsView, Blocklist, CollectorStatus, CollectSettings, CookieStatusView, WeiboAccountStatus } from "../../../shared/types.ts";
import { COLLECTOR_SITE_LABEL } from "../../../shared/types.ts";
import { api } from "../lib/api.ts";
import type { SettingsSection } from "../lib/router.ts";
import { useApi } from "../lib/hooks.ts";
import { daysUntil, fmtAgo, fmtDate, fmtNum } from "../lib/format.ts";
import { Button, ErrorNote, Field, Panel, Spinner, Toggle, cx, useToast } from "../ui.tsx";
import { BriefSettingsSection } from "./BriefSettings.tsx";
import { AiUsagePanel } from "./AiUsage.tsx";
import { BlocklistEditor } from "../components/Blocklist.tsx";

type CookieStatus = CookieStatusView;
type SettingsResponse = {
  ai: AiSettingsView;
  collect: CollectSettings;
  blocklist: Blocklist;
  cookies: CookieStatus;
  presets: Record<string, { label: string; baseUrl: string; model: string; extraBody: string; jsonMode: boolean; hint: string }>;
};

const SECTION_TITLE: Record<SettingsSection, { title: string; hint: string }> = {
  ai: { title: "AI 模型", hint: "研判用的大模型。默认 DeepSeek，也可以接任意 OpenAI 兼容的服务；下面能看到近 7 / 30 天的用量与预估费用。" },
  collect: { title: "采集与保留", hint: "新项目的默认采集间隔、每次取多少条、正文兜底、数据保留时间，以及全局的作者 / 域名黑名单。" },
  accounts: { title: "平台账号", hint: "需要登录才能搜索的平台（目前是微博）。" },
  collector: { title: "本机采集器", hint: "抖音、小红书、黑猫投诉、携程点评由放在公司电脑上的采集器采集后回传。" },
  brief: { title: "推送与预警", hint: "定时生成舆情日报、周报，系统出问题时实时预警，都推送到企业微信、钉钉、飞书群或自家平台。" },
};

/** 设置按左侧菜单分成几页，每页只显示一个分区；改完立即生效，重启不丢。 */
export function SettingsPage({ section }: { section: SettingsSection }) {
  const { data, error, reload } = useApi<SettingsResponse>("/api/settings");
  const system = useApi<{ collectorLastSeen: string | null; collector: CollectorStatus; aiBlockReason: string | null; pendingAi: number; pendingContent: number; scheduler: boolean }>("/api/system", { refreshMs: 20_000 });
  if (!data) return error ? <ErrorNote message={error} onRetry={() => void reload()} /> : <Spinner />;
  const meta = SECTION_TITLE[section];
  return (
    <div className="max-w-[920px]">
      <header className="mb-5">
        <h1 className="text-[26px] font-bold">{meta.title}</h1>
        <p className="mt-1.5 text-ink-2">{meta.hint}设置保存在数据库里，改完立即生效。</p>
      </header>
      {section === "ai" && <AiSection initial={data.ai} presets={data.presets} blockReason={system.data?.aiBlockReason ?? null} pending={system.data?.pendingAi ?? 0} onSaved={() => void reload()} />}
      {section === "collect" && (
        <>
          <CollectSection initial={data.collect} hasDeepseek={data.ai.hasApiKey && /deepseek\.com/.test(data.ai.baseUrl)} />
          <GlobalBlocklistSection initial={data.blocklist} />
        </>
      )}
      {section === "accounts" && <AccountsSection initial={data.cookies} />}
      {section === "collector" && <CollectorSection lastSeen={system.data?.collectorLastSeen ?? null} status={system.data?.collector ?? null} />}
      {section === "brief" && <BriefSettingsSection />}
    </div>
  );
}

function AiSection({ initial, presets, blockReason, pending, onSaved }: { initial: AiSettingsView; presets: SettingsResponse["presets"]; blockReason: string | null; pending: number; onSaved: () => void }) {
  const toast = useToast();
  const [form, setForm] = useState({ ...initial, apiKey: "" });
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{ ok: boolean; text: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => setForm({ ...initial, apiKey: "" }), [initial]);
  const set = <K extends keyof typeof form>(k: K, v: (typeof form)[K]) => setForm((f) => ({ ...f, [k]: v }));
  const preset = presets[form.preset] ?? presets.custom!;

  const choosePreset = (key: string) => {
    const p = presets[key];
    if (!p) return;
    setForm((f) => ({ ...f, preset: key, baseUrl: p.baseUrl || f.baseUrl, model: p.model || (key === "custom" ? "" : f.model), extraBody: p.extraBody, jsonMode: p.jsonMode }));
  };

  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      const { apiKey, ...rest } = form;
      await api.put<AiSettingsView>("/api/settings/ai", { ...rest, ...(apiKey ? { apiKey } : {}) });
      toast("AI 设置已保存");
      onSaved();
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
      await save();
      const r = await api.post<{ ok: boolean; model: string; ms: number; reply: string }>("/api/settings/ai/test");
      setTestResult({ ok: r.ok, text: r.ok ? `连接正常：${r.model}，响应 ${(r.ms / 1000).toFixed(1)} 秒` : `能连上，但返回内容不符合预期：${r.reply}` });
    } catch (err) {
      setTestResult({ ok: false, text: err instanceof Error ? err.message : String(err) });
    } finally {
      setTesting(false);
    }
  };

  return (
    <section id="ai" className="scroll-mt-20">
      <Panel title="模型连接" actions={<span className="text-[13px] text-ink-3">今天已研判 <span className="tnum">{fmtNum(initial.usedToday)}</span> 条</span>}>
        <div className="space-y-4">
          {blockReason && pending > 0 && (
            <ErrorNote message={`${blockReason}。现在有 ${pending} 条舆情在等待研判，配置好后会自动处理。`} />
          )}
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="服务商" hint={preset.hint}>
              <select className="field" value={form.preset} onChange={(e) => choosePreset(e.target.value)}>
                {Object.entries(presets).map(([k, p]) => (
                  <option key={k} value={k}>
                    {p.label}
                  </option>
                ))}
              </select>
            </Field>
            <label className="flex items-center gap-3 pt-7">
              <Toggle checked={form.enabled} onChange={(v) => set("enabled", v)} label="启用 AI 研判" />
              启用 AI 研判
            </label>
            <Field label="接口地址" hint="OpenAI 兼容的地址，不要带 /chat/completions">
              <input className="field" value={form.baseUrl} onChange={(e) => set("baseUrl", e.target.value)} placeholder="https://api.deepseek.com" />
            </Field>
            <Field label="模型">
              <input className="field" value={form.model} onChange={(e) => set("model", e.target.value)} placeholder="deepseek-flash" />
            </Field>
            <Field label="密钥" hint={initial.hasApiKey ? `已保存：${initial.apiKeyMasked}。留空表示不修改。` : "本地模型（如 Ollama）可以不填。"}>
              <input className="field" type="password" autoComplete="off" value={form.apiKey} onChange={(e) => set("apiKey", e.target.value)} placeholder={initial.hasApiKey ? "不修改请留空" : "sk-..."} />
            </Field>
            <Field label="每天最多研判" hint="超出后暂停到第二天，防止费用失控">
              <input type="number" min={0} className="field" value={form.dailyLimit} onChange={(e) => set("dailyLimit", Number(e.target.value))} />
            </Field>
          </div>
          <details className="rounded-md border border-line px-3 py-2">
            <summary className="cursor-pointer text-[13px] font-medium text-ink-2">高级参数</summary>
            <div className="mt-3 grid gap-4 pb-1 sm:grid-cols-2">
              <Field label="每批几条" hint="一次请求研判的条数，越大越省钱但越容易出错">
                <input type="number" min={1} max={20} className="field" value={form.batchSize} onChange={(e) => set("batchSize", Number(e.target.value))} />
              </Field>
              <Field label="超时（秒）">
                <input type="number" min={10} max={600} className="field" value={form.timeoutSec} onChange={(e) => set("timeoutSec", Number(e.target.value))} />
              </Field>
              <Field label="温度" hint="0 最稳定，打分口径最一致">
                <input type="number" min={0} max={2} step={0.1} className="field" value={form.temperature} onChange={(e) => set("temperature", Number(e.target.value))} />
              </Field>
              <label className="flex items-center gap-3 pt-7">
                <Toggle checked={form.jsonMode} onChange={(v) => set("jsonMode", v)} label="JSON 输出模式" />
                JSON 输出模式
              </label>
              <Field label="额外请求参数（JSON）" hint="原样合并进请求体。DeepSeek 默认用它关闭思考模式，打分又快又便宜。" className="sm:col-span-2">
                <textarea className="field font-mono text-[13px]" rows={2} value={form.extraBody} onChange={(e) => set("extraBody", e.target.value)} placeholder='{"thinking":{"type":"disabled"}}' />
              </Field>
            </div>
          </details>
          {error && <ErrorNote message={error} />}
          {testResult && (
            <p className={`flex items-start gap-2 text-[14px] ${testResult.ok ? "text-ink" : "text-high"}`}>
              {testResult.ok && <CircleCheck className="mt-0.5 size-4 shrink-0 text-ok" aria-hidden />}
              {testResult.text}
            </p>
          )}
          <div className="flex gap-2">
            <Button variant="primary" busy={saving && !testing} onClick={() => void save()}>
              保存
            </Button>
            <Button busy={testing} icon={<PlugZap className="size-4" aria-hidden />} onClick={() => void test()}>
              保存并测试连接
            </Button>
          </div>
        </div>
      </Panel>
      <AiUsagePanel currentModel={initial.model} />
    </section>
  );
}

function CollectSection({ initial, hasDeepseek }: { initial: CollectSettings; hasDeepseek: boolean }) {
  const toast = useToast();
  const [form, setForm] = useState(initial);
  const [saving, setSaving] = useState(false);
  const set = <K extends keyof CollectSettings>(k: K, v: CollectSettings[K]) => setForm((f) => ({ ...f, [k]: v }));
  const save = async () => {
    setSaving(true);
    try {
      setForm(await api.put<CollectSettings>("/api/settings/collect", form));
      toast("采集设置已保存");
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setSaving(false);
    }
  };
  return (
    <section id="collect" className="scroll-mt-20">
      <Panel title="采集参数">
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="新项目默认采集间隔（小时）">
            <input type="number" min={1} max={168} className="field" value={form.defaultIntervalHours} onChange={(e) => set("defaultIntervalHours", Number(e.target.value))} />
          </Field>
          <Field label="每个搜索词每个源取多少条" hint="5–50。多了更全，但请求更多、更容易被限流">
            <input type="number" min={5} max={50} className="field" value={form.resultsPerQuery} onChange={(e) => set("resultsPerQuery", Number(e.target.value))} />
          </Field>
          <Field label="舆情保留天数" hint="0 表示永久保留。没有被任何项目收录的内容只留 30 天">
            <input type="number" min={0} max={3650} className="field" value={form.retentionDays} onChange={(e) => set("retentionDays", Number(e.target.value))} />
          </Field>
          <label className="flex items-start gap-3 pt-7">
            <Toggle checked={form.fetchFallback} onChange={(v) => set("fetchFallback", v)} label="正文抓取失败时用 DeepSeek 兜底" />
            <span>
              正文抓取失败时用 DeepSeek 兜底
              <span className="block text-[13px] text-ink-3">{hasDeepseek ? "有些媒体网站会拦截程序访问，兜底按次计费，每千次约 0.75 美元" : "需要先在上面配置 DeepSeek 密钥"}</span>
            </span>
          </label>
        </div>
        <div className="mt-4">
          <Button variant="primary" busy={saving} onClick={() => void save()}>
            保存
          </Button>
        </div>
      </Panel>
    </section>
  );
}

/** 全局黑名单：所有项目都不要的营销号、广告号、垃圾站，采集时直接丢弃 */
function GlobalBlocklistSection({ initial }: { initial: Blocklist }) {
  const toast = useToast();
  const [saved, setSaved] = useState(initial);
  const [form, setForm] = useState(initial);
  const [saving, setSaving] = useState(false);
  const dirty = JSON.stringify(form) !== JSON.stringify(saved);
  const save = async () => {
    setSaving(true);
    try {
      const next = await api.put<Blocklist>("/api/settings/blocklist", form);
      setSaved(next);
      setForm(next);
      toast("全局黑名单已保存，下一轮采集起生效");
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setSaving(false);
    }
  };
  return (
    <section id="blocklist" className="mt-6 scroll-mt-20">
      <Panel title="全局黑名单">
        <p className="mb-4 text-[13px] leading-relaxed text-ink-2">
          固定几个营销号、旅行社广告号、垃圾站反复入库时加在这里：采集时直接丢弃，不入库、不匹配任何项目、不送 AI 研判，看板更干净也省 AI 费用。只想在某个项目里屏蔽的，在项目设置里加项目黑名单。在舆情详情里也可以一键屏蔽作者或网站。
        </p>
        <BlocklistEditor value={form} onChange={setForm} scope="all" />
        <div className="mt-4 flex items-center gap-3">
          <Button variant="primary" busy={saving} disabled={!dirty} onClick={() => void save()}>
            保存
          </Button>
          {dirty && <span className="text-[13px] text-ink-3">有改动还没保存</span>}
        </div>
      </Panel>
    </section>
  );
}

function AccountsSection({ initial }: { initial: CookieStatus }) {
  const toast = useToast();
  const [status, setStatus] = useState(initial);
  const [cookie, setCookie] = useState("");
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const test = async () => {
    setTesting(true);
    try {
      const next = await api.post<CookieStatus>("/api/settings/cookies/test");
      setStatus(next);
      const c = next.weibo.check;
      if (!c) return;
      if (!c.ok) toast(`微博 Cookie 无效：${c.error}`, "error");
      else if (c.loggedIn === false) toast("能搜索，但这是访客身份，没有登录账号", "error");
      else toast(c.nickname ? `连接正常：已登录「${c.nickname}」` : "连接正常，搜索接口可用");
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setTesting(false);
    }
  };
  const save = async (value: string) => {
    setSaving(true);
    try {
      setStatus(await api.put<CookieStatus>("/api/settings/cookies", { weibo: value }));
      setCookie("");
      toast(value ? "微博 Cookie 已保存，正在测试连接" : "微博 Cookie 已清除");
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), "error");
      return;
    } finally {
      setSaving(false);
    }
    // 保存后马上测一次，不用等试抓或下一轮采集
    if (value) await test();
  };
  const w = status.weibo;
  return (
    <section id="accounts" className="scroll-mt-20">
      <Panel title="微博">
        <p className="mb-3 text-[14px] text-ink-2">
          微博搜索需要登录状态。建议用一个专门的小号：浏览器登录 weibo.com，按 F12 打开开发者工具，在「网络（Network）」里任选一个 weibo.com 的请求，复制「请求标头」里 Cookie 的整段值粘贴到下面（注意：不要用控制台 <code className="rounded bg-sunken px-1 text-[12px]">document.cookie</code> 获取，核心凭证 <code className="rounded bg-sunken px-1 text-[12px]">SUB</code> 为 HttpOnly 无法被脚本读取）。保存后会自动测试连接，之后也可以随时点「测试连接」。
        </p>
        <WeiboStatus w={w} testing={testing} />
        <Field label="微博 Cookie">
          <textarea className="field font-mono text-[12px]" rows={3} value={cookie} onChange={(e) => setCookie(e.target.value)} placeholder="SUB=...; SUBP=...; ..." autoComplete="off" spellCheck={false} />
        </Field>
        <div className="mt-3 flex flex-wrap gap-2">
          <Button variant="primary" busy={saving} disabled={!cookie.trim() || testing} onClick={() => void save(cookie)}>
            保存 Cookie
          </Button>
          {w.configured && (
            <Button busy={testing} disabled={saving} icon={<PlugZap className="size-4" aria-hidden />} onClick={() => void test()}>
              测试连接
            </Button>
          )}
          {w.configured && (
            <Button variant="ghost" disabled={saving || testing} onClick={() => void save("")}>
              清除
            </Button>
          )}
        </div>
      </Panel>
    </section>
  );
}

/** 微博账号状态：最近一次检查的结果、登录与到期时间、缺少 SUB 的提醒 */
function WeiboStatus({ w, testing }: { w: WeiboAccountStatus; testing: boolean }) {
  if (!w.configured) return <p className="mb-3 text-[13px] text-ink-3">还没有配置，微博源会被跳过。</p>;
  const c = w.check;
  const when = c ? `${c.via === "collect" ? "采集时" : "测试于"}${fmtAgo(c.checkedAt)}` : "";
  const line = (tone: "ok" | "warn" | "bad" | "info", children: React.ReactNode) => {
    const Icon = tone === "ok" ? CircleCheck : tone === "bad" ? CircleX : tone === "warn" ? TriangleAlert : Info;
    return (
      <p className={cx("flex items-start gap-1.5", tone === "bad" && "text-high")}>
        <Icon className={cx("mt-0.5 size-4 shrink-0", tone === "ok" ? "text-ok" : tone === "warn" ? "text-mid" : tone === "info" ? "text-ink-3" : "")} aria-hidden />
        <span>{children}</span>
      </p>
    );
  };
  const left = w.expiresAt ? daysUntil(w.expiresAt) : null;
  return (
    <div role="status" className="mb-4 space-y-1.5 rounded-md border border-line bg-sunken px-3 py-2.5 text-[13px]">
      {testing ? (
        <Spinner label="正在测试连接：检查登录身份，并按采集的方式搜一次…" />
      ) : !c ? (
        line("info", <>已保存（{fmtAgo(w.updatedAt)}更新），还没有测试连接。</>)
      ) : !c.ok ? (
        line("bad", <>Cookie 无效：{c.error}（{when}）{c.nickname && <span className="text-ink-2">。上次登录的账号是「{c.nickname}」</span>}</>)
      ) : c.loggedIn === false ? (
        line("warn", <>能搜索，但这是<strong>访客身份</strong>，没有登录账号（{when}）。访客状态随时可能被微博限制，建议用小号登录 weibo.com 后重新复制 Cookie。</>)
      ) : (
        line(
          "ok",
          <>
            连接正常：{c.nickname ? <>已登录「<strong>{c.nickname}</strong>」{c.uid && <span className="text-ink-3">（uid {c.uid}）</span>}</> : c.loggedIn ? "已登录" : "搜索接口可用（没能确认登录的账号）"}
            ，搜索接口正常（{when}）
          </>,
        )
      )}
      {left !== null && w.expiresAt
        ? left <= 0
          ? line("bad", <>按 Cookie 里的到期时间，已于 {fmtDate(w.expiresAt)} 过期，请重新登录后粘贴。</>)
          : line(left <= 7 ? "warn" : "info", <>{w.loginAt && <>登录于 {fmtDate(w.loginAt)}，</>}预计 {fmtDate(w.expiresAt)} 到期（还有 {left} 天）{left <= 7 && "，到期前请重新登录并粘贴"}。</>)
        : line("info", <>{w.loginAt && <>登录于 {fmtDate(w.loginAt)}（{fmtAgo(w.loginAt)}）。</>}Cookie 里没有到期时间：微博登录一般能保持几周到几个月，系统每次采集都会检查，失效时会在这里和总览提示。</>)}
      {!w.hasAuth && line("bad", <>缺少核心登录凭证 SUB（请勿用 document.cookie，改从 F12 网络请求头复制）。</>)}
    </div>
  );
}

const SITE_NAME: Record<string, string> = COLLECTOR_SITE_LABEL;

function CollectorSection({ lastSeen, status }: { lastSeen: string | null; status: CollectorStatus | null }) {
  const origin = window.location.origin;
  // 和实时预警同样的判断：有心跳的超过 3 个心跳间隔（至少 30 分钟），旧版采集器超过 12 小时
  const limitMs = status?.heartbeatAt ? Math.max(30, (status.intervalMinutes ?? 10) * 3) * 60_000 : 12 * 3_600_000;
  const offline = Boolean(lastSeen && Date.now() - Date.parse(lastSeen) > limitMs);
  return (
    <section id="collector" className="scroll-mt-20">
      <Panel title="安装与运行">
        <p className="mb-3 text-[14px] text-ink-2">
          抖音、小红书、黑猫投诉要登录，携程有滑块验证，服务器直接请求拿不到数据。本机采集器运行在一台常开的电脑上，用真实的浏览器（Chrome）登录后按项目搜索词搜索（携程按项目设置里填的景点页读取点评），再把结果推送回来。它低频运行（默认每 5 小时一轮），模拟正常浏览。
        </p>
        <div className="mb-4 space-y-1 text-[13px]">
          {lastSeen ? (
            offline ? (
              <p className="flex items-center gap-1.5 text-high">
                <CircleX className="size-4 shrink-0" aria-hidden />
                已离线：最近一次连接在 {fmtAgo(lastSeen)}，请检查那台电脑是否开机、采集器是否在运行
              </p>
            ) : (
              <p className="flex items-center gap-1.5">
                <CircleCheck className="size-4 text-ok" aria-hidden />
                最近一次连接：{fmtAgo(lastSeen)}
                {status?.heartbeatAt ? `（每 ${status.intervalMinutes ?? 10} 分钟发一次心跳）` : ""}
              </p>
            )
          ) : (
            <p className="text-ink-3">还没有连接过。</p>
          )}
          {lastSeen && !status?.heartbeatAt && (
            <p className="flex items-start gap-1.5 text-ink-2">
              <Info className="mt-0.5 size-4 shrink-0 text-ink-3" aria-hidden />
              这是旧版采集器，没有心跳，只在每轮开始时连接一次。更新采集器脚本（重新下载本项目的 scripts/local-collector.mjs）后，离线、平台登录失效能在半小时内预警。
            </p>
          )}
          {Object.entries(status?.sites ?? {}).map(([site, st]) => (
            <p key={site} className={cx("flex items-center gap-1.5", !st.ok && "text-high")}>
              {st.ok ? <CircleCheck className="size-4 shrink-0 text-ok" aria-hidden /> : <CircleX className="size-4 shrink-0" aria-hidden />}
              {SITE_NAME[site] ?? site}：{st.ok ? "正常" : `${st.error ?? "采集受阻"}，请在那台电脑上运行 login ${site} 重新登录或手动完成验证`}
              <span className="text-ink-3">（{fmtAgo(st.at)}）</span>
            </p>
          ))}
        </div>
        <ol className="list-decimal space-y-3 pl-5 text-[14px] leading-relaxed">
          <li>
            在「开放接口」新建一个密钥，权限勾选「推送」。
          </li>
          <li>
            在那台电脑上安装 Node.js 22 以上和 Chrome，下载本项目代码，在项目目录运行 <code className="rounded bg-sunken px-1">npm i playwright</code>。
          </li>
          <li>
            扫码登录（只需一次，登录状态保存在那台电脑上）：
            <Code text="node scripts/local-collector.mjs login douyin" />
            <Code text="node scripts/local-collector.mjs login xhs" />
            <Code text="node scripts/local-collector.mjs login heimao" />
            黑猫投诉用微博账号扫码登录。携程不登录也能看点评，登录后验证少一些；采集时遇到滑块验证，也是运行
            <code className="mx-1 rounded bg-sunken px-1">login ctrip</code>
            打开浏览器手动拖一下。不用的平台可以在「信息源」里停用。
          </li>
          <li>
            启动采集（建议设为开机自启）：
            <Code text={`SERVER_URL=${origin} API_KEY=yq_... node scripts/local-collector.mjs serve`} />
            Windows 用 <code className="rounded bg-sunken px-1">set SERVER_URL=...</code> 分行设置后再运行。
          </li>
        </ol>
        <p className="mt-4 text-[13px] text-ink-3">请遵守各平台的用户协议，保持低频；采集量大或要求稳定时，建议改用采购的数据接口（「信息源 → 自定义搜索接口」或开放接口推送）。</p>
      </Panel>
    </section>
  );
}

function Code({ text }: { text: string }) {
  return <code className="my-1.5 block rounded-md border border-line bg-sunken px-3 py-1.5 font-mono text-[13px] break-all">{text}</code>;
}
