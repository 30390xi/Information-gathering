import { useEffect, useState } from "react";
import { FlaskConical, Plus, Trash2, X } from "lucide-react";
import type { Platform, SourceType, SourceView } from "../../../shared/types.ts";
import { COLLECTOR_WITHIN_TEXT, defaultCollectorOptions, PLATFORM_LABEL, PLATFORMS, SOURCE_TYPES } from "../../../shared/types.ts";
import { api } from "../lib/api.ts";
import { useApi } from "../lib/hooks.ts";
import { fmtTime } from "../lib/format.ts";
import { navigate } from "../lib/router.ts";
import { Button, Dialog, ErrorNote, Field, Panel, Segmented, Spinner, TagInput, Toggle, cx, useToast } from "../ui.tsx";

type Kind = "sites" | "api" | "rss" | "html" | "json";

const KINDS: { kind: Kind; title: string; text: string }[] = [
  { kind: "sites", title: "媒体站点（按域名搜索）", text: "填几个媒体官网的域名，例如 scol.com.cn。系统用项目搜索词在这些网站里站内搜索，不用写任何规则。最省事，推荐。" },
  { kind: "api", title: "自定义搜索接口", text: "网站自己的搜索页，或采购的数据服务接口。地址里用 {{query}} 代表搜索词，返回 JSON、网页或 RSS 都可以。" },
  { kind: "rss", title: "RSS 订阅", text: "网站提供 RSS 时首选。定时抓最新文章，用项目关键词匹配。" },
  { kind: "html", title: "网页栏目", text: "没有 RSS 的栏目列表页，用 CSS 选择器指出每条新闻在哪。" },
  { kind: "json", title: "JSON 列表接口", text: "返回最新内容列表的接口，填结果数组路径和字段对应关系。" },
];

const FIELD_LABELS: [string, string, boolean][] = [
  ["title", "标题", true],
  ["url", "链接", true],
  ["summary", "摘要", false],
  ["publishedAt", "发布时间", false],
  ["siteName", "来源名称", false],
  ["author", "作者", false],
  ["content", "正文", false],
  ["platform", "平台", false],
  ["likes", "点赞数", false],
  ["comments", "评论数", false],
  ["shares", "转发数", false],
  ["views", "播放/阅读数", false],
];

const HTML_FIELDS: [string, string, string][] = [
  ["itemSelector", "条目选择器（必填）", "ul.news-list > li"],
  ["titleSelector", "标题选择器", "留空用链接文字"],
  ["linkSelector", "链接选择器", "留空用第一个链接"],
  ["summarySelector", "摘要选择器", ""],
  ["timeSelector", "时间选择器", "span.date"],
  ["timeAttr", "时间属性", "datetime（留空取文字）"],
  ["siteSelector", "来源选择器", ""],
];

type Draft = {
  id?: string;
  name: string;
  type: SourceType;
  platform: Platform;
  scope: "public" | "project";
  enabled: boolean;
  fetchContent: boolean;
  intervalHours: number;
  config: Record<string, unknown>;
};

function kindOf(t: SourceType): Kind | null {
  if (t === "so360" || t === "deepseek") return "sites";
  if (t === "api" || t === "rss" || t === "html" || t === "json") return t;
  return null;
}

function newDraft(kind: Kind): Draft {
  const base = { name: "", platform: "news" as Platform, scope: "project" as const, enabled: true, fetchContent: true, intervalHours: 5 };
  if (kind === "sites") return { ...base, type: "so360", config: { sites: [] } };
  if (kind === "api") return { ...base, type: "api", scope: "public", config: { url: "", format: "json", method: "GET", fieldMap: { title: "", url: "" } } };
  if (kind === "json") return { ...base, type: "json", config: { url: "", fieldMap: { title: "", url: "" } } };
  return { ...base, type: kind, config: { url: "" } };
}

/** 本机采集器的采集方式：随采集任务下发，不用改采集器脚本。抖音、小红书有排序和热门评论；携程有「只要中差评」；黑猫投诉只有时间范围 */
function CollectorOptionsPanel({ site, config, onChange }: { site: string; config: Record<string, unknown>; onChange: (patch: Record<string, unknown>) => void }) {
  const def = defaultCollectorOptions(site);
  const sort = config.sort === "general" ? "general" : "latest";
  const within = [0, 1, 7, 180].includes(Number(config.within)) ? Number(config.within) : def.within;
  const comments = Number(config.comments ?? 0) || 0;
  const lowOnly = config.lowOnly === undefined ? def.lowOnly === true : config.lowOnly === true;
  const withinField = (hint: string) => (
    <Field label="发布时间" hint={hint}>
      <select className="field" value={within} onChange={(e) => onChange({ within: Number(e.target.value) })}>
        {[1, 7, 180, 0].map((d) => (
          <option key={d} value={d}>
            {COLLECTOR_WITHIN_TEXT[d as 0 | 1 | 7 | 180]}
          </option>
        ))}
      </select>
    </Field>
  );
  return (
    <Panel title={site === "ctrip" ? "读取方式" : "搜索方式"}>
      {site === "ctrip" ? (
        <div className="grid gap-5 sm:grid-cols-2">
          {withinField("只回传这段时间里发表的点评。每轮最多往后翻 3 页（约 30 条），读到已经收录过的就停。")}
          <label className="flex items-start gap-3 sm:pt-6">
            <Toggle checked={lowOnly} onChange={(v) => onChange({ lowOnly: v })} label="只要中差评" />
            <span>
              只要中差评
              <span className="mt-0.5 block text-[13px] text-ink-3">3 分及以下的点评；关掉则好评也收进来，AI 照常研判。</span>
            </span>
          </label>
        </div>
      ) : site === "heimao" ? (
        <div className="grid gap-5 sm:grid-cols-2">{withinField("投诉少、处理周期长，默认看半年内的；第一轮会把这段时间的投诉补进来。")}</div>
      ) : (
        <div className="grid gap-5 sm:grid-cols-3">
          <Field label="排序" hint="按最新发布，比「综合」少抓几个月前的老爆款。">
            <select className="field" value={sort} onChange={(e) => onChange({ sort: e.target.value })}>
              <option value="latest">最新发布</option>
              <option value="general">综合</option>
            </select>
          </Field>
          {withinField(site === "xhs" ? "小红书页面上找得到筛选项时才生效。" : "采集每 5 小时一轮时，选 24 小时内最省事。")}
          <Field label="热门评论" hint="新内容打开详情页带回高赞评论给 AI 研判；每条多等十几秒，也更容易触发验证。">
            <select className="field" value={comments} onChange={(e) => onChange({ comments: Number(e.target.value) })}>
              <option value={0}>不抓</option>
              <option value={5}>每条带回 5 条</option>
              <option value={10}>每条带回 10 条</option>
              <option value={20}>每条带回 20 条</option>
            </select>
          </Field>
        </div>
      )}
      <p className="mt-3 text-[13px] text-ink-3">
        改完保存后，采集器下一轮取任务时生效（需要 2026-12 之后的采集器脚本{site === "ctrip" || site === "heimao" ? "；旧版采集器不会采集这个平台，请先更新" : ""}）。
      </p>
    </Panel>
  );
}

/** 常用模板：点一下预填好，改改就能保存 */
const TEMPLATES: { title: string; text: string; draft: () => Draft }[] = [
  {
    title: "公众号文章（DeepSeek 联网搜索）",
    text: "用项目搜索词在 mp.weixin.qq.com 里搜被收录的公众号文章，适合广撒网。DeepSeek 按次计费（每千次约 5 元），建议只给需要的项目勾选。",
    draft: () => ({ name: "公众号文章", type: "deepseek", platform: "wechat", scope: "project", enabled: true, fetchContent: false, intervalHours: 5, config: { sites: ["mp.weixin.qq.com"], days: 3, needContent: true } }),
  },
  {
    title: "公众号订阅（WeWe RSS）",
    text: "盯本地媒体号、文旅大 V、本地生活号：自己部署 WeWe RSS 并关注这些公众号，把它的订阅地址填进来，定时拉最新发文，系统自己抓正文、按关键词匹配。",
    draft: () => ({ name: "重点公众号", type: "rss", platform: "wechat", scope: "public", enabled: true, fetchContent: true, intervalHours: 2, config: { url: "http://WeWe-RSS的地址:4000/feeds/all.atom" } }),
  },
  {
    title: "数字报（报纸电子版）",
    text: "按日期逐版读取报纸电子版（人民日报、经济日报等同一套电子版系统），只保留写到西藏的稿件；原文链接就是报社官网的版面稿件，可核验，可在「数据导出与补齐」里补采历史。",
    draft: () => ({ name: "人民日报（数字报）", type: "paper", platform: "paper", scope: "public", enabled: true, fetchContent: false, intervalHours: 6, config: { baseUrl: "http://paper.people.com.cn/rmrb/pc/", paperName: "人民日报", tibetOnly: true } }),
  },
  {
    title: "官方媒体微博账号",
    text: "读取官方媒体、政务微博账号含关键词的发文（带转发、评论、点赞、视频播放量），可按时间段补采历史。需要微博 Cookie 和账号 uid。",
    draft: () => ({ name: "官方媒体微博账号", type: "weibo_user", platform: "weibo", scope: "public", enabled: true, fetchContent: false, intervalHours: 6, config: { fromMedia: true, accounts: [], keywords: ["西藏"], days: 3 } }),
  },
];

/** 微博账号：一行「名称:uid」 */
function accountsToText(v: unknown): string {
  return (Array.isArray(v) ? v : []).map((a) => (a && typeof a === "object" ? `${String((a as { name?: string }).name ?? "")}:${String((a as { uid?: string }).uid ?? "")}` : "")).filter(Boolean).join("\n");
}
function textToAccounts(t: string): { uid: string; name: string }[] {
  return t
    .split(/\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => {
      const [name = "", uid = ""] = l.split(/[:：]/).map((x) => x.trim());
      return { name: name || uid, uid: uid.replace(/\D/g, "") || (/^\d+$/.test(name) ? name : "") };
    })
    .filter((a) => a.uid);
}

function OfficialSourcePanel({ draft, setCfg, setInterval: setHours }: { draft: Draft; setCfg: (p: Record<string, unknown>) => void; setInterval: (h: number) => void }) {
  const cfg = draft.config;
  const [accounts, setAccounts] = useState(() => accountsToText(cfg.accounts));
  const interval = (
    <Field label="多久读一次（小时）" hint={draft.type === "paper" ? "每次读今天和昨天的报纸（已完整读过的日期不再读）" : "每次读最近几天的发文"}>
      <input type="number" min={1} max={168} className="field" value={draft.intervalHours} onChange={(e) => setHours(Number(e.target.value))} />
    </Field>
  );
  if (draft.type === "paper") {
    return (
      <Panel title="数字报">
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="报纸名称" hint="作为来源名称；发布媒体按它识别">
            <input className="field" value={String(cfg.paperName ?? "")} onChange={(e) => setCfg({ paperName: e.target.value })} placeholder="人民日报" />
          </Field>
          <Field label="电子版地址" hint="到 pc/ 为止。人民日报 http://paper.people.com.cn/rmrb/pc/，经济日报 http://paper.ce.cn/pc/">
            <input className="field" value={String(cfg.baseUrl ?? "")} onChange={(e) => setCfg({ baseUrl: e.target.value })} />
          </Field>
          {interval}
          <label className="flex items-start gap-3 sm:pt-6">
            <Toggle checked={cfg.tibetOnly !== false} onChange={(v) => setCfg({ tibetOnly: v })} label="只保留写到西藏的稿件" />
            <span>
              只保留写到西藏的稿件
              <span className="mt-0.5 block text-[13px] text-ink-3">一天一两百篇稿件，绝大多数与西藏无关，没必要全部入库。</span>
            </span>
          </label>
        </div>
        <p className="mt-3 text-[13px] text-ink-3">
          要补齐历史（例如 1 月 1 日以来）：保存后到 <a href="#/data">数据导出与补齐 → 补采历史</a>。
        </p>
      </Panel>
    );
  }
  return (
    <Panel title="微博账号">
      <div className="grid gap-4 sm:grid-cols-2">
        <label className="flex items-start gap-3 sm:col-span-2">
          <Toggle checked={cfg.fromMedia !== false} onChange={(v) => setCfg({ fromMedia: v })} label="读取官方媒体库里的微博账号" />
          <span>
            读取官方媒体库里填了 uid 的微博账号
            <span className="mt-0.5 block text-[13px] text-ink-3">
              在 <a href="#/tibet">西藏专项设置 → 官方媒体</a> 给每家媒体填「名称:uid」。
            </span>
          </span>
        </label>
        <Field label="其它账号（名称:uid，一行一个）" hint="uid 是账号主页地址 weibo.com/u/ 后面的数字">
          <textarea className="field text-[13px]" rows={4} value={accounts} onChange={(e) => setAccounts(e.target.value)} onBlur={() => setCfg({ accounts: textToAccounts(accounts) })} />
        </Field>
        <Field label="只要含这些词的发文" hint="每个词各搜一次；留空 = 账号全部发文">
          <TagInput label="关键词" value={(cfg.keywords as string[]) ?? []} onChange={(v) => setCfg({ keywords: v })} placeholder="西藏" max={20} />
        </Field>
        <Field label="定时运行时往前看几天">
          <input type="number" min={1} max={30} className="field" value={Number(cfg.days ?? 3)} onChange={(e) => setCfg({ days: Number(e.target.value) })} />
        </Field>
        {interval}
      </div>
    </Panel>
  );
}

type TestResult = { ok: boolean; items: { title: string; url: string; siteName?: string | null; publishedAt?: string | null; summary?: string | null }[]; error: string | null; ms: number };

export function SourceEditor({ id }: { id: string | null }) {
  const toast = useToast();
  const existing = useApi<SourceView[]>(id ? "/api/sources" : null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [testQuery, setTestQuery] = useState("九寨沟");
  const [testing, setTesting] = useState(false);
  const [test, setTest] = useState<TestResult | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const source = id ? existing.data?.find((s) => s.id === id) ?? null : null;

  useEffect(() => {
    if (source && !draft) {
      setDraft({ id: source.id, name: source.name, type: source.type, platform: source.platform, scope: source.scope, enabled: source.enabled, fetchContent: source.fetchContent, intervalHours: source.intervalHours, config: source.config });
    }
  }, [source, draft]);

  if (id && !existing.data) return existing.error ? <ErrorNote message={existing.error} /> : <Spinner />;
  if (id && !source) return <ErrorNote message="信息源不存在" />;

  if (!draft) {
    return (
      <div className="max-w-[900px]">
        <h1 className="mb-1 text-[26px] font-bold">添加信息源</h1>
        <p className="mb-5 text-ink-2">选择接入方式。添加后在项目里勾选，或设为公共源让所有项目都用。</p>
        <ul className="grid list-none gap-3 p-0 md:grid-cols-2">
          {KINDS.map((k) => (
            <li key={k.kind}>
              <button type="button" onClick={() => setDraft(newDraft(k.kind))} className="h-full w-full rounded-lg border border-line bg-panel p-4 text-left transition-colors hover:border-btn">
                <span className="block font-semibold">{k.title}</span>
                <span className="mt-1 block text-[13px] leading-relaxed text-ink-2">{k.text}</span>
              </button>
            </li>
          ))}
        </ul>
        <h2 className="mt-7 mb-3 text-[15px] font-semibold">常用模板</h2>
        <ul className="grid list-none gap-3 p-0 md:grid-cols-2">
          {TEMPLATES.map((t) => (
            <li key={t.title}>
              <button type="button" onClick={() => setDraft(t.draft())} className="h-full w-full rounded-lg border border-line bg-panel p-4 text-left transition-colors hover:border-btn">
                <span className="block font-semibold">{t.title}</span>
                <span className="mt-1 block text-[13px] leading-relaxed text-ink-2">{t.text}</span>
              </button>
            </li>
          ))}
        </ul>
        <div className="mt-5">
          <Button variant="ghost" onClick={() => navigate("/sources")}>
            返回信息源
          </Button>
        </div>
      </div>
    );
  }

  const kind = kindOf(draft.type);
  const builtin = source?.builtin ?? false;
  const cfg = draft.config;
  const setCfg = (patch: Record<string, unknown>) => setDraft((d) => (d ? { ...d, config: { ...d.config, ...patch } } : d));
  const set = <K extends keyof Draft>(key: K, value: Draft[K]) => setDraft((d) => (d ? { ...d, [key]: value } : d));
  const mode = SOURCE_TYPES[draft.type].mode;

  const payload = () => ({ name: draft.name, type: draft.type, platform: draft.platform, scope: draft.scope, enabled: draft.enabled, fetchContent: draft.fetchContent, intervalHours: draft.intervalHours, config: draft.config });

  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      if (id) await api.put(`/api/sources/${encodeURIComponent(id)}`, payload());
      else await api.post("/api/sources", payload());
      toast(id ? "已保存" : "信息源已添加");
      navigate("/sources");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const runTest = async () => {
    setTesting(true);
    setTest(null);
    try {
      setTest(await api.post<TestResult>("/api/sources/test", { ...payload(), id: id ?? undefined, query: testQuery }));
    } catch (err) {
      setTest({ ok: false, items: [], error: err instanceof Error ? err.message : String(err), ms: 0 });
    } finally {
      setTesting(false);
    }
  };

  const remove = async () => {
    if (!id) return;
    try {
      await api.del(`/api/sources/${encodeURIComponent(id)}`);
      toast("信息源已删除");
      navigate("/sources");
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), "error");
    }
  };

  const fieldMap = (cfg.fieldMap ?? {}) as Record<string, string>;
  const headers = Object.entries((cfg.headers ?? {}) as Record<string, string>);
  const showJson = draft.type === "json" || (draft.type === "api" && (cfg.format ?? "json") === "json");
  const showHtml = draft.type === "html" || (draft.type === "api" && cfg.format === "html");

  return (
    <div className="max-w-[1180px]">
      <header className="mb-5">
        <p className="text-[13px] text-ink-3">{SOURCE_TYPES[draft.type].label}</p>
        <h1 className="mt-1 mb-0 text-[26px] font-bold">{id ? draft.name || "编辑信息源" : "添加信息源"}</h1>
      </header>
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1fr)_380px]">
        <div className="space-y-5">
          <Panel title="基本信息">
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="名称">
                <input className="field" value={draft.name} onChange={(e) => set("name", e.target.value)} placeholder={kind === "sites" ? "例如：四川主流媒体" : "例如：四川在线旅游频道"} maxLength={40} />
              </Field>
              <Field label="平台" hint="列表里用来分类显示；内容自带平台时以内容为准。">
                <select className="field" value={draft.platform} onChange={(e) => set("platform", e.target.value as Platform)}>
                  {PLATFORMS.map((p) => (
                    <option key={p} value={p}>
                      {PLATFORM_LABEL[p]}
                    </option>
                  ))}
                </select>
              </Field>
              <div className="sm:col-span-2">
                <span className="mb-1.5 block text-[13px] font-medium">作用范围</span>
                <Segmented
                  label="作用范围"
                  value={draft.scope}
                  options={[
                    { value: "project", label: "专属源：只给勾选它的项目用" },
                    { value: "public", label: "公共源：所有项目都用" },
                  ]}
                  onChange={(v) => set("scope", v)}
                  size="sm"
                />
              </div>
              <label className="flex items-center gap-3">
                <Toggle checked={draft.enabled} onChange={(v) => set("enabled", v)} label="启用" />
                启用
              </label>
            </div>
          </Panel>

          {kind === "sites" && (
            <Panel title="站点与搜索方式">
              <div className="space-y-4">
                {!builtin && (
                  <div>
                    <span className="mb-1.5 block text-[13px] font-medium">用什么搜</span>
                    <Segmented
                      label="搜索方式"
                      value={draft.type}
                      options={[
                        { value: "so360", label: "360 新闻（免费）" },
                        { value: "deepseek", label: "DeepSeek 联网搜索（按次计费）" },
                      ]}
                      onChange={(v) => set("type", v)}
                      size="sm"
                    />
                  </div>
                )}
                <Field group label="限定域名" hint={builtin ? "留空表示全网搜索。" : "每个域名单独站内搜索。只填域名，不要带 http:// 和路径，例如 scol.com.cn、sc.people.com.cn。"}>
                  <TagInput label="域名" value={(cfg.sites as string[]) ?? []} onChange={(v) => setCfg({ sites: v })} placeholder="scol.com.cn" max={30} />
                </Field>
                {draft.type === "deepseek" && (
                  <div className="grid gap-4 sm:grid-cols-2">
                    <Field label="只要最近几天的内容" hint="0 表示不限">
                      <input type="number" min={0} max={30} className="field" value={Number(cfg.days ?? 3)} onChange={(e) => setCfg({ days: Number(e.target.value) })} />
                    </Field>
                    <Field label="单独的密钥（可选）" hint="留空则用「系统设置 → AI 模型」里的 DeepSeek 密钥">
                      <input className="field" type="password" value={String(cfg.apiKey ?? "")} onChange={(e) => setCfg({ apiKey: e.target.value })} placeholder="sk-..." autoComplete="off" />
                    </Field>
                    <label className="flex items-center gap-3">
                      <Toggle checked={cfg.needContent !== false} onChange={(v) => setCfg({ needContent: v })} label="同时返回正文" />
                      同时返回正文（省去再抓详情页）
                    </label>
                  </div>
                )}
                {draft.type === "so360" && (
                  <label className="flex items-center gap-3">
                    <Toggle checked={draft.fetchContent} onChange={(v) => set("fetchContent", v)} label="抓取正文" />
                    命中项目后抓取正文（AI 研判更准）
                  </label>
                )}
              </div>
            </Panel>
          )}

          {(draft.type === "api" || draft.type === "rss" || draft.type === "html" || draft.type === "json") && (
            <Panel title={draft.type === "api" ? "接口" : "抓取地址"}>
              <div className="space-y-4">
                <Field label={draft.type === "api" ? "地址模板" : "地址"} hint={draft.type === "api" ? "用 {{query}} 代表搜索词（会自动 URL 编码）。例如 https://so.example.com/search?q={{query}}" : undefined}>
                  <input className="field" value={String(cfg.url ?? "")} onChange={(e) => setCfg({ url: e.target.value })} placeholder="https://" />
                </Field>
                {draft.type === "api" && (
                  <div>
                    <span className="mb-1.5 block text-[13px] font-medium">返回格式</span>
                    <Segmented
                      label="返回格式"
                      value={String(cfg.format ?? "json")}
                      options={[
                        { value: "json", label: "JSON" },
                        { value: "html", label: "网页" },
                        { value: "rss", label: "RSS" },
                      ]}
                      onChange={(v) => setCfg({ format: v })}
                      size="sm"
                    />
                  </div>
                )}
                {(draft.type === "api" || draft.type === "json") && (
                  <div className="grid gap-4 sm:grid-cols-[10em_1fr]">
                    <Field label="请求方式">
                      <select className="field" value={String(cfg.method ?? "GET")} onChange={(e) => setCfg({ method: e.target.value })}>
                        <option value="GET">GET</option>
                        <option value="POST">POST</option>
                      </select>
                    </Field>
                    {cfg.method === "POST" && (
                      <Field label="请求体" hint={draft.type === "api" ? "JSON 里放搜索词用 {{query_json}}，例如 {\"keyword\":\"{{query_json}}\"}" : undefined}>
                        <textarea className="field font-mono text-[13px]" rows={3} value={String(cfg.body ?? "")} onChange={(e) => setCfg({ body: e.target.value })} />
                      </Field>
                    )}
                  </div>
                )}
                {draft.type !== "rss" && (
                  <div>
                    <span className="mb-1.5 block text-[13px] font-medium">请求头</span>
                    <p className="mb-2 text-[12px] text-ink-3">采购的接口通常要在这里放密钥，例如 Authorization: Bearer xxx。保存后密钥会打码显示。</p>
                    <div className="space-y-2">
                      {headers.map(([k, v], i) => (
                        <div key={i} className="flex gap-2">
                          <input className="field !w-48" value={k} aria-label="请求头名称" onChange={(e) => setCfg({ headers: Object.fromEntries(headers.map(([hk, hv], j) => (j === i ? [e.target.value, hv] : [hk, hv]))) })} />
                          <input className="field" value={v} aria-label="请求头的值" onChange={(e) => setCfg({ headers: Object.fromEntries(headers.map(([hk, hv], j) => (j === i ? [hk, e.target.value] : [hk, hv]))) })} />
                          <button type="button" aria-label="删除这个请求头" className="rounded px-2 text-ink-3 hover:bg-sunken hover:text-ink" onClick={() => setCfg({ headers: Object.fromEntries(headers.filter((_, j) => j !== i)) })}>
                            <X className="size-4" aria-hidden />
                          </button>
                        </div>
                      ))}
                      <Button size="sm" variant="ghost" icon={<Plus className="size-3.5" aria-hidden />} onClick={() => setCfg({ headers: { ...Object.fromEntries(headers), [headers.length ? `header-${headers.length + 1}` : "authorization"]: "" } })}>
                        添加请求头
                      </Button>
                    </div>
                  </div>
                )}
                {showJson && (
                  <div className="space-y-3">
                    <Field label="结果数组路径" hint="例如 data.list；留空自动找第一个对象数组">
                      <input className="field" value={String(cfg.listPath ?? "")} onChange={(e) => setCfg({ listPath: e.target.value })} placeholder="data.list" />
                    </Field>
                    <div>
                      <span className="mb-1.5 block text-[13px] font-medium">字段对应</span>
                      <p className="mb-2 text-[12px] text-ink-3">填每条结果里对应字段的路径，例如 title、author.name；链接可以用模板 https://site.com/a/{"{id}"}。</p>
                      <div className="grid gap-2 sm:grid-cols-2">
                        {FIELD_LABELS.map(([key, label, required]) => (
                          <label key={key} className="flex items-center gap-2">
                            <span className="w-24 shrink-0 text-[13px] text-ink-2">
                              {label}
                              {required && <span className="text-high">*</span>}
                            </span>
                            <input className="field !py-1.5 text-[13px]" value={fieldMap[key] ?? ""} onChange={(e) => setCfg({ fieldMap: { ...fieldMap, [key]: e.target.value } })} />
                          </label>
                        ))}
                      </div>
                    </div>
                  </div>
                )}
                {showHtml && (
                  <div className="grid gap-3 sm:grid-cols-2">
                    {HTML_FIELDS.map(([key, label, ph]) => (
                      <Field key={key} label={label}>
                        <input className="field font-mono text-[13px]" value={String(cfg[key] ?? "")} onChange={(e) => setCfg({ [key]: e.target.value })} placeholder={ph} />
                      </Field>
                    ))}
                  </div>
                )}
                {mode === "feed" && (
                  <div className="grid gap-4 sm:grid-cols-2">
                    <Field label="抓取间隔">
                      <select className="field" value={draft.intervalHours} onChange={(e) => set("intervalHours", Number(e.target.value))}>
                        {[1, 2, 3, 4, 5, 6, 8, 12, 24].map((h) => (
                          <option key={h} value={h}>
                            每 {h} 小时
                          </option>
                        ))}
                      </select>
                    </Field>
                    <label className="flex items-center gap-3 pt-6">
                      <Toggle checked={draft.fetchContent} onChange={(v) => set("fetchContent", v)} label="抓取正文" />
                      抓取新文章的正文再匹配
                    </label>
                  </div>
                )}
              </div>
            </Panel>
          )}

          {(draft.type === "paper" || draft.type === "weibo_user") && <OfficialSourcePanel draft={draft} setCfg={setCfg} setInterval={(h) => set("intervalHours", h)} />}
          {draft.type === "weibo" && <BuiltinNote text="微博需要登录状态才能搜索。在「系统设置 → 平台账号」粘贴 weibo.com 登录后的 Cookie。Cookie 失效后这里会显示原因。" href="#/settings/accounts" action="去粘贴 Cookie" />}
          {draft.type === "bili" && <BuiltinNote text="B 站视频搜索免登录，按发布时间取最新的视频。" />}
          {draft.type === "local" &&
            (draft.config.site === "push" ? (
              <BuiltinNote text="外部系统或采购的数据服务通过开放接口 POST /open/v1/ingest 推送的内容都记在这个源下。" href="#/api" action="查看开放接口" />
            ) : draft.config.site === "manual" ? (
              <BuiltinNote text="在「采集结果」或项目页点「补录舆情」手动录入的内容记在这个源下。" href="#/results" action="去补录" />
            ) : draft.config.site === "import" ? (
              <BuiltinNote text="在「西藏专项 → 数据导出与补齐」导入的 Excel / CSV（采购的舆情系统导出的数据等）记在这个源下。" href="#/data" action="去导入" />
            ) : (
              <>
                {draft.config.site === "ctrip" ? (
                  <BuiltinNote
                    text="携程点评由本机采集器打开各项目设置里「点评页面」填的携程景点页，切到按时间排序，读取页面自己加载的游客点评后回传。点评不按关键词，直接收进对应项目；点评里提到了别的景区，那个项目按关键词照常收录。"
                    href="#/settings/collector"
                    action="查看本机采集器说明"
                  />
                ) : draft.config.site === "heimao" ? (
                  <BuiltinNote
                    text="黑猫投诉要登录微博才能搜索，服务器直接请求拿不到。由本机采集器用项目搜索词在黑猫投诉里搜索后回传，第一次用请在采集电脑上运行 login heimao 扫码登录微博。投诉详情页同样要登录，内容用搜索结果里的摘要（带投诉对象和诉求）。"
                    href="#/settings/collector"
                    action="查看本机采集器说明"
                  />
                ) : (
                  <BuiltinNote text="抖音、小红书需要登录且有反爬，由放在公司电脑上的本机采集器用浏览器采集后回传。" href="#/settings/collector" action="查看本机采集器说明" />
                )}
                <CollectorOptionsPanel site={String(draft.config.site)} config={draft.config} onChange={(patch) => setDraft((d) => (d ? { ...d, config: { ...d.config, ...patch } } : d))} />
              </>
            ))}

          {error && <ErrorNote message={error} />}
          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line pt-4">
            <div className="flex gap-2">
              <Button variant="primary" busy={saving} onClick={() => void save()}>
                {id ? "保存修改" : "添加信息源"}
              </Button>
              <Button variant="ghost" onClick={() => navigate("/sources")}>
                取消
              </Button>
            </div>
            {id && !builtin && (
              <Button variant="danger" icon={<Trash2 className="size-4" aria-hidden />} onClick={() => setConfirmDelete(true)}>
                删除信息源
              </Button>
            )}
          </div>
        </div>

        {draft.type !== "local" && (
          <aside className="lg:sticky lg:top-20 lg:self-start">
            <Panel title="试抓">
              <p className="mb-3 text-[13px] text-ink-2">按当前填写的配置真的请求一次，看看能抓到什么。不会入库。</p>
              {mode === "search" && (
                <Field label="试抓用的搜索词">
                  <input className="field" value={testQuery} onChange={(e) => setTestQuery(e.target.value)} />
                </Field>
              )}
              <Button className="mt-3 w-full" busy={testing} icon={<FlaskConical className="size-4" aria-hidden />} onClick={() => void runTest()}>
                试抓一次
              </Button>
              {test && (
                <div className="mt-4">
                  {test.error ? (
                    <ErrorNote message={test.error} />
                  ) : (
                    <p className="text-[13px] text-ink-2">
                      抓到 <span className="num font-semibold text-ink">{test.items.length}</span> 条，用时 {(test.ms / 1000).toFixed(1)} 秒
                    </p>
                  )}
                  <ul className="mt-2 list-none space-y-2.5 p-0">
                    {test.items.slice(0, 10).map((it) => (
                      <li key={it.url} className="text-[13px]">
                        <a href={it.url} target="_blank" rel="noreferrer noopener" className="line-clamp-2 text-ink no-underline hover:underline">
                          {it.title}
                        </a>
                        <span className="text-[12px] text-ink-3">
                          {[it.siteName, fmtTime(it.publishedAt)].filter(Boolean).join("  ") || "没有来源和时间"}
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </Panel>
          </aside>
        )}
      </div>

      <Dialog
        open={confirmDelete}
        onClose={() => setConfirmDelete(false)}
        title={`删除「${draft.name}」？`}
        footer={
          <>
            <Button variant="ghost" onClick={() => setConfirmDelete(false)}>
              取消
            </Button>
            <Button variant="danger" onClick={() => void remove()}>
              删除
            </Button>
          </>
        }
      >
        <p className="text-ink-2">已经采集到的舆情会保留，只是以后不再从这个源采集。</p>
      </Dialog>
    </div>
  );
}

function BuiltinNote({ text, href, action }: { text: string; href?: string; action?: string }) {
  return (
    <div className={cx("rounded-lg border border-line bg-panel px-4 py-3 text-[14px] text-ink-2")}>
      {text}
      {href && action && (
        <a href={href} className="ml-1 text-ink underline-offset-2 hover:underline">
          {action}
        </a>
      )}
    </div>
  );
}
