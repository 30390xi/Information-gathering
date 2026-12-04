import { useMemo, useState } from "react";
import { FlaskConical, Loader2, Plus, Trash2, X } from "lucide-react";
import { t } from "../lib/i18n.ts";
import { formatInterval, radarFetch, relativeTime, useRadarData, type RadarSourceInfo } from "./api.ts";
import { Badge, Button, Field, INPUT, Notice, SELECT, Segmented, Toggle } from "./ui.tsx";

const INTERVALS = [300, 600, 900, 1800, 3600, 7200, 21600, 43200, 86400];

type TestItem = { title: string; url: string; publishedAt?: string | null; summary?: string | null };
type TestResult = { ok: boolean; items: TestItem[]; error?: string; degraded?: string | null; elapsedMs: number };

export function SourceManager({ notify, onChanged }: { notify: (m: string) => void; onChanged: () => void }) {
  const sources = useRadarData<{ sources: RadarSourceInfo[] }>("/api/radar/sources");
  const [filter, setFilter] = useState<"all" | "generic" | "freebie" | "search">("all");
  const [q, setQ] = useState("");
  const [adding, setAdding] = useState(false);
  const list = useMemo(() => {
    const kw = q.trim().toLowerCase();
    return (sources.data?.sources ?? [])
      .filter((s) => (filter === "all" ? true : filter === "search" ? s.search : !s.search && s.profile === filter))
      .filter((s) => !kw || s.name.toLowerCase().includes(kw) || s.id.includes(kw))
      .sort((a, b) => Number(b.enabled) - Number(a.enabled) || a.name.localeCompare(b.name));
  }, [sources.data, filter, q]);

  const patch = async (s: RadarSourceInfo, body: Record<string, unknown>, okMsg: string) => {
    try {
      await radarFetch(`/api/radar/sources/${encodeURIComponent(s.id)}`, { method: "PATCH", json: body });
      notify(okMsg);
      sources.reload();
      onChanged();
    } catch (err) {
      notify(err instanceof Error ? err.message : String(err));
    }
  };

  const remove = async (s: RadarSourceInfo) => {
    if (!window.confirm(t("删除信息源「{name}」？已采集的内容会保留。", { name: s.name }))) return;
    try {
      await radarFetch(`/api/radar/sources/${encodeURIComponent(s.id)}`, { method: "DELETE" });
      notify(t("已删除"));
      sources.reload();
      onChanged();
    } catch (err) {
      notify(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div>
      <div className="flex flex-wrap items-center gap-2 border-b border-ink-100 px-5 py-3">
        <Segmented
          label={t("信息源筛选")}
          value={filter}
          onChange={setFilter}
          options={[{ value: "all", label: t("全部") }, { value: "generic", label: t("通用管线") }, { value: "freebie", label: t("资源分类管线") }, { value: "search", label: t("主动搜索") }]}
        />
        <input className={`${INPUT} w-56`} value={q} onChange={(e) => setQ(e.target.value)} placeholder={t("按名称或 id 过滤")} aria-label={t("按名称或 id 过滤")} />
        <Button variant="primary" className="ml-auto" onClick={() => setAdding(true)}><Plus size={13} /> {t("添加信息源")}</Button>
      </div>
      <p className="px-5 pt-3 text-[12px] leading-relaxed text-ink-500">
        {t("「通用管线」只做清洗、去重和主题分类，适合自定义关注的源；「资源分类管线」沿用原有的白嫖/好价/新闻判定与 AI 审核。两种管线的内容都会实时交给监控任务匹配。")}
      </p>
      {sources.error ? <p className="px-5 py-4 text-[12px] text-alert">{sources.error}</p> : null}
      <ul className="divide-y divide-ink-100">
        {list.map((s) => (
          <li key={s.id} className="flex flex-wrap items-center gap-x-3 gap-y-1.5 px-5 py-2.5">
            <Toggle label={t("启用 {name}", { name: s.name })} checked={s.enabled} disabled={s.search} onChange={(v) => void patch(s, { enabled: v }, v ? t("已启用") : t("已停用"))} />
            <div className="min-w-0 flex-1">
              <p className={`truncate text-[13px] font-medium ${s.enabled ? "text-ink-950" : "text-ink-400"}`}>{s.name}</p>
              <p className="flex flex-wrap items-center gap-1.5 text-[11px] text-ink-500">
                <code className="font-mono">{s.id}</code>
                <Badge>{s.kind}</Badge>
                {s.lastStatus === "failed" ? <Badge tone="bad" title={s.lastError ?? ""}>{t("失败")}</Badge> : s.lastStatus === "degraded" ? <Badge tone="warn" title={s.lastError ?? ""}>{t("部分失败")}</Badge> : null}
                {s.lastRunAt ? <span>{t("上次采集 {time}", { time: relativeTime(s.lastRunAt) })}</span> : null}
                <span>{t("{n} 条内容", { n: s.items })}</span>
              </p>
            </div>
            {s.search ? (
              <span className="text-[11px] text-ink-500">{t("由监控任务驱动")}</span>
            ) : (
              <>
                <select aria-label={t("处理管线")} className={`${SELECT} h-7 text-[12px]`} value={s.profile} onChange={(e) => void patch(s, { profile: e.target.value }, t("已切换处理管线，对之后入库的内容生效"))}>
                  <option value="generic">{t("通用管线")}</option>
                  <option value="freebie">{t("资源分类管线")}</option>
                </select>
                <select aria-label={t("采集间隔")} className={`${SELECT} h-7 text-[12px]`} value={s.intervalSec} onChange={(e) => void patch(s, { intervalSec: Number(e.target.value) }, t("采集间隔已更新"))}>
                  {(INTERVALS.includes(s.intervalSec) ? INTERVALS : [...INTERVALS, s.intervalSec].sort((a, b) => a - b)).map((sec) => (
                    <option key={sec} value={sec}>{t("每 {interval}", { interval: formatInterval(sec) })}</option>
                  ))}
                </select>
                {!s.builtIn ? (
                  <Button size="sm" variant="ghost" aria-label={t("删除 {name}", { name: s.name })} onClick={() => void remove(s)}><Trash2 size={13} /></Button>
                ) : null}
              </>
            )}
          </li>
        ))}
      </ul>
      {adding ? <AddSourceDialog onClose={() => setAdding(false)} onCreated={(msg) => { setAdding(false); notify(msg); sources.reload(); onChanged(); }} /> : null}
    </div>
  );
}

function AddSourceDialog({ onClose, onCreated }: { onClose: () => void; onCreated: (msg: string) => void }) {
  const [kind, setKind] = useState<"rss" | "html" | "json">("rss");
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [intervalSec, setIntervalSec] = useState(1800);
  const [profile, setProfile] = useState<"generic" | "freebie">("generic");
  const [html, setHtml] = useState({ itemSelector: "", titleSelector: "", linkSelector: "", summarySelector: "", timeSelector: "", timeAttr: "" });
  const [json, setJson] = useState({ listPath: "", title: "title", url: "url", summary: "", publishedAt: "", author: "" });
  const [test, setTest] = useState<TestResult | null>(null);
  const [busy, setBusy] = useState<"test" | "save" | null>(null);
  const [error, setError] = useState<string | null>(null);

  const config = (): Record<string, unknown> => {
    const clean = (o: Record<string, string>) => Object.fromEntries(Object.entries(o).filter(([, v]) => v.trim()).map(([k, v]) => [k, v.trim()]));
    if (kind === "html") return { url, ...clean(html) };
    if (kind === "json") {
      const { listPath, ...fields } = json;
      return { url, ...(listPath.trim() ? { listPath: listPath.trim() } : {}), fieldMap: clean(fields) };
    }
    return { url };
  };

  const runTest = async () => {
    setBusy("test");
    setError(null);
    try {
      setTest(await radarFetch<TestResult>("/api/radar/sources/test", { method: "POST", json: { kind, config: config() } }));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  const save = async () => {
    setBusy("save");
    setError(null);
    try {
      const res = await radarFetch<{ id: string; summary: { inserted?: number; status?: string; error?: string | null } }>("/api/radar/sources", {
        method: "POST",
        json: { name, kind, intervalSec, profile, config: config() },
      });
      onCreated(res.summary.status === "failed" ? t("已添加，但首次采集失败：{err}", { err: res.summary.error ?? "" }) : t("已添加「{name}」，首次采集入库 {n} 条", { name, n: res.summary.inserted ?? 0 }));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  const htmlField = (key: keyof typeof html, label: string, placeholder: string) => (
    <Field label={label}>
      <input className={`${INPUT} font-mono text-[12px]`} value={html[key]} onChange={(e) => setHtml({ ...html, [key]: e.target.value })} placeholder={placeholder} />
    </Field>
  );
  const jsonField = (key: keyof typeof json, label: string, placeholder: string) => (
    <Field label={label}>
      <input className={`${INPUT} font-mono text-[12px]`} value={json[key]} onChange={(e) => setJson({ ...json, [key]: e.target.value })} placeholder={placeholder} />
    </Field>
  );

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center sm:items-center sm:p-4" role="dialog" aria-modal="true" aria-label={t("添加信息源")}>
      <button type="button" aria-label={t("关闭")} className="backdrop-enter absolute inset-0 bg-overlay backdrop-blur-[1px]" onClick={onClose} />
      <div className="pop-enter relative flex max-h-[92dvh] w-full max-w-3xl flex-col rounded-t-xl bg-surface shadow-2xl sm:rounded-xl">
        <header className="flex items-center justify-between border-b border-ink-200 px-5 py-3">
          <h2 className="text-[15px] font-semibold text-ink-950">{t("添加信息源")}</h2>
          <Button variant="ghost" aria-label={t("关闭")} onClick={onClose}><X size={16} /></Button>
        </header>
        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
          <Segmented label={t("类型")} value={kind} onChange={(k) => { setKind(k); setTest(null); }} options={[{ value: "rss", label: "RSS / Atom" }, { value: "html", label: t("网页列表") }, { value: "json", label: t("JSON 接口") }]} />
          <p className="text-[12px] leading-relaxed text-ink-500">
            {kind === "rss" ? t("站点提供 RSS 时首选；也可以用 RSSHub 等服务把没有 RSS 的站点转成 RSS。") : kind === "html" ? t("没有 RSS 的页面：用 CSS 选择器指出每条内容的位置，链接默认取条目里的第一个链接。") : t("返回 JSON 的接口：指出结果数组路径，再把字段映射成标题、链接等；字段支持 a.b 路径和 https://x.com/{id} 模板。")}
          </p>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label={t("名称")}><input className={INPUT} value={name} onChange={(e) => setName(e.target.value)} placeholder={t("例如：某某公司新闻中心")} /></Field>
            <Field label={t("地址")}><input className={INPUT} value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://" /></Field>
            <Field label={t("采集间隔")}>
              <select className={SELECT} value={intervalSec} onChange={(e) => setIntervalSec(Number(e.target.value))}>
                {INTERVALS.map((s) => <option key={s} value={s}>{t("每 {interval}", { interval: formatInterval(s) })}</option>)}
              </select>
            </Field>
            <Field label={t("处理管线")}>
              <select className={SELECT} value={profile} onChange={(e) => setProfile(e.target.value as "generic" | "freebie")}>
                <option value="generic">{t("通用管线（推荐）")}</option>
                <option value="freebie">{t("资源分类管线")}</option>
              </select>
            </Field>
          </div>
          {kind === "html" ? (
            <div className="grid gap-3 rounded-md border border-ink-200 p-3 sm:grid-cols-2">
              {htmlField("itemSelector", t("条目选择器（必填）"), "ul.news > li")}
              {htmlField("titleSelector", t("标题选择器"), "h3")}
              {htmlField("linkSelector", t("链接选择器"), "a.title")}
              {htmlField("summarySelector", t("摘要选择器"), "p.desc")}
              {htmlField("timeSelector", t("时间选择器"), "time")}
              {htmlField("timeAttr", t("时间属性（留空取文字）"), "datetime")}
            </div>
          ) : null}
          {kind === "json" ? (
            <div className="grid gap-3 rounded-md border border-ink-200 p-3 sm:grid-cols-2">
              {jsonField("listPath", t("结果数组路径"), "data.list")}
              {jsonField("title", t("标题字段（必填）"), "title")}
              {jsonField("url", t("链接字段（必填）"), "url 或 https://x.com/item/{id}")}
              {jsonField("summary", t("摘要字段"), "summary")}
              {jsonField("publishedAt", t("时间字段"), "created_at")}
              {jsonField("author", t("作者字段"), "user.name")}
            </div>
          ) : null}
          {error ? <Notice tone="bad">{error}</Notice> : null}
          {test ? (
            <div className="rounded-md border border-ink-200">
              <div className="flex items-center justify-between border-b border-ink-100 px-3 py-2 text-[12px]">
                <span className={test.ok ? "text-deal" : "text-alert"}>
                  {test.ok ? t("抽取到 {n} 条（{ms} ms）", { n: test.items.length, ms: test.elapsedMs }) : test.error ?? test.degraded ?? t("没有抽取到内容")}
                </span>
              </div>
              <ul className="max-h-64 divide-y divide-ink-100 overflow-y-auto">
                {test.items.map((it) => (
                  <li key={it.url} className="px-3 py-1.5">
                    <p className="truncate text-[12px] text-ink-950">{it.title}</p>
                    <p className="truncate text-[11px] text-ink-500">{it.url}{it.publishedAt ? ` · ${relativeTime(it.publishedAt)}` : ""}</p>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </div>
        <footer className="flex items-center justify-end gap-2 border-t border-ink-200 px-5 py-3">
          <Button onClick={() => void runTest()} disabled={!url || busy !== null}>
            {busy === "test" ? <Loader2 size={13} className="animate-spin" /> : <FlaskConical size={13} />} {t("试抓")}
          </Button>
          <Button variant="primary" onClick={() => void save()} disabled={!name.trim() || !url || busy !== null}>
            {busy === "save" ? <Loader2 size={13} className="animate-spin" /> : <Plus size={13} />} {t("保存并采集")}
          </Button>
        </footer>
      </div>
    </div>
  );
}
