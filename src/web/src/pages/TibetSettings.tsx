/**
 * 西藏专项设置：报头与期号、统计口径（互动量、舆情等级、重磅稿件）、官方媒体库、自定义地市词。
 */
import { useEffect, useState } from "react";
import { Plus, RotateCcw, Trash2 } from "lucide-react";
import type { LevelThreshold, MediaEntry, MediaLevel, Platform, Region, ReportKind, TibetSettings } from "../../../shared/types.ts";
import { MEDIA_LEVEL_TEXT, PLATFORM_LABEL, PLATFORMS, REGIONS, REGION_FULL, REPORT_KIND_TEXT } from "../../../shared/types.ts";
import { api } from "../lib/api.ts";
import { loadTibetSettings, type TibetSettingsResponse } from "../lib/tibet.ts";
import { Button, ErrorNote, Field, Panel, Spinner, Toggle, useToast } from "../ui.tsx";
import { useProjects } from "../App.tsx";

const lines = (v: string[]) => v.join("\n");
const parseLines = (v: string) =>
  v
    .split(/[\n,，、]/)
    .map((x) => x.trim())
    .filter(Boolean);

function NumberInput({ value, onChange, label }: { value: number; onChange: (v: number) => void; label: string }) {
  return <input aria-label={label} className="field !w-28" inputMode="numeric" value={value} onChange={(e) => onChange(Number(e.target.value.replace(/\D/g, "")) || 0)} />;
}

function Threshold({ value, onChange, name }: { value: LevelThreshold; onChange: (v: LevelThreshold) => void; name: string }) {
  return (
    <div className="flex flex-wrap items-center gap-2 text-[14px]">
      <span className="w-40 shrink-0">{name}</span>阅读 ≥
      <NumberInput label={`${name}阅读量`} value={value.reads} onChange={(v) => onChange({ ...value, reads: v })} />
      或转发 ≥
      <NumberInput label={`${name}转发量`} value={value.shares} onChange={(v) => onChange({ ...value, shares: v })} />
      或评论 ≥
      <NumberInput label={`${name}评论量`} value={value.comments} onChange={(v) => onChange({ ...value, comments: v })} />
    </div>
  );
}

/** 微博账号：一行「名称:uid」 */
const accountsText = (m: MediaEntry) => m.accounts.filter((a) => a.platform === "weibo").map((a) => `${a.name}${a.uid ? `:${a.uid}` : ""}`).join("\n");
function parseAccounts(text: string, m: MediaEntry): MediaEntry["accounts"] {
  const others = m.accounts.filter((a) => a.platform !== "weibo");
  const weibo = text
    .split(/\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => {
      const [name, uid] = l.split(/[:：]/).map((x) => x.trim());
      return { platform: "weibo" as Platform, name: name || uid || "", ...(uid && /^\d+$/.test(uid) ? { uid } : {}) };
    })
    .filter((a) => a.name);
  return [...others, ...weibo];
}

/** 失焦时才解析（输入到一半的「名称:」不会被吞掉）；外部改了账号（例如删掉上面一家媒体）时跟着刷新 */
function AccountsInput({ media, onCommit }: { media: MediaEntry; onCommit: (a: MediaEntry["accounts"]) => void }) {
  const [text, setText] = useState(() => accountsText(media));
  useEffect(() => setText(accountsText(media)), [media]);
  return <textarea className="field text-[13px]" rows={3} value={text} onChange={(e) => setText(e.target.value)} onBlur={() => onCommit(parseAccounts(text, media))} placeholder="名称:uid，一行一个" />;
}

function MediaTable({ media, onChange, defaults }: { media: MediaEntry[]; onChange: (m: MediaEntry[]) => void; defaults: MediaEntry[] }) {
  const set = (i: number, patch: Partial<MediaEntry>) => onChange(media.map((m, k) => (k === i ? { ...m, ...patch } : m)));
  return (
    <div className="space-y-3">
      {media.map((m, i) => (
        <div key={i} className="rounded-md border border-line p-3">
          <div className="flex flex-wrap items-center gap-3">
            <Toggle checked={m.enabled} onChange={(v) => set(i, { enabled: v })} label={`启用「${m.name}」`} />
            <input className="field !h-8 !w-44 !py-0 font-medium" value={m.name} aria-label="媒体名称" onChange={(e) => set(i, { name: e.target.value })} />
            <select className="field !h-8 !w-32 !py-0" value={m.level} aria-label="媒体类型" onChange={(e) => set(i, { level: e.target.value as MediaLevel })}>
              {(Object.keys(MEDIA_LEVEL_TEXT) as MediaLevel[]).map((l) => (
                <option key={l} value={l}>
                  {MEDIA_LEVEL_TEXT[l]}
                </option>
              ))}
            </select>
            <span className="flex-1" />
            <Button size="sm" variant="ghost" icon={<Trash2 className="size-3.5" aria-hidden />} aria-label={`删除「${m.name}」`} onClick={() => onChange(media.filter((_, k) => k !== i))} />
          </div>
          <div className="mt-2 grid grid-cols-1 gap-3 md:grid-cols-3">
            <Field label="账号名 / 来源名" hint="各平台的账号名、网站名，一行一个">
              <textarea className="field text-[13px]" rows={3} value={lines(m.aliases)} onChange={(e) => set(i, { aliases: parseLines(e.target.value) })} />
            </Field>
            <Field label="网站域名" hint="官网、客户端、数字报，例如 people.com.cn">
              <textarea className="field text-[13px]" rows={3} value={lines(m.domains)} onChange={(e) => set(i, { domains: parseLines(e.target.value) })} />
            </Field>
            <Field label="微博账号（名称:uid）" hint="uid 是账号主页地址 weibo.com/u/后面的数字；填了才能按账号补采历史">
              <AccountsInput media={m} onCommit={(accounts) => set(i, { accounts })} />
            </Field>
          </div>
        </div>
      ))}
      <div className="flex gap-2">
        <Button size="sm" icon={<Plus className="size-3.5" aria-hidden />} onClick={() => onChange([...media, { name: "新媒体", level: "other", aliases: [], domains: [], accounts: [], enabled: true }])}>
          添加媒体
        </Button>
        <Button size="sm" variant="ghost" icon={<RotateCcw className="size-3.5" aria-hidden />} onClick={() => confirm("恢复为默认媒体库？自己加的媒体和修改会丢失。") && onChange(defaults)}>
          恢复默认
        </Button>
      </div>
    </div>
  );
}

export function TibetSettingsPage() {
  const toast = useToast();
  const { projects } = useProjects();
  const [data, setData] = useState<TibetSettingsResponse | null>(null);
  const [draft, setDraft] = useState<TibetSettings | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    loadTibetSettings(true).then(
      (r) => {
        setData(r);
        setDraft(r.settings);
      },
      (err: unknown) => setError(err instanceof Error ? err.message : String(err)),
    );
  }, []);
  if (error) return <ErrorNote message={error} />;
  if (!draft || !data) return <Spinner />;
  const r = draft.rules;
  const rep = draft.report;
  const setRules = (patch: Partial<TibetSettings["rules"]>) => setDraft({ ...draft, rules: { ...r, ...patch } });
  const setReport = (patch: Partial<TibetSettings["report"]>) => setDraft({ ...draft, report: { ...rep, ...patch } });
  const save = async () => {
    setBusy(true);
    try {
      const next = await api.put<TibetSettings>("/api/tibet/settings", draft);
      setDraft(next);
      await loadTibetSettings(true).then(setData);
      toast("已保存；改了媒体库或地市词时，已有内容会在后台重新标注");
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setBusy(false);
    }
  };
  const dirty = JSON.stringify(draft) !== JSON.stringify(data.settings);
  return (
    <div className="max-w-[1100px] space-y-4">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-[26px] font-bold">西藏专项设置</h1>
          <p className="mt-1.5 max-w-[60em] text-ink-2">报告的报头和期号、传播数据与舆情等级的口径、官方媒体库、自定义地市词。{data.tagging.pending ? `后台还有 ${data.tagging.pending} 条内容在重新标注。` : ""}</p>
        </div>
        <Button variant="primary" busy={busy} disabled={!dirty} onClick={() => void save()}>
          保存
        </Button>
      </header>

      <Panel title="报头与报告">
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
          <Field label="编发单位">
            <input className="field" value={rep.org} onChange={(e) => setReport({ org: e.target.value })} />
          </Field>
          <Field label="监测部门" hint="导语里「监测时段内××捕获……」">
            <input className="field" value={rep.dept} onChange={(e) => setReport({ dept: e.target.value })} />
          </Field>
          <Field label="报送" className="md:col-span-2">
            <input className="field" value={rep.recipients} onChange={(e) => setReport({ recipients: e.target.value })} />
          </Field>
          <Field label="专题名称" hint="日报、周报里单列一节，例如「冬游西藏」；留空不出这一节">
            <input className="field" value={rep.topicName} onChange={(e) => setReport({ topicName: e.target.value })} />
          </Field>
          <Field label="专题关键词" hint="标题或摘要里含任一词即算">
            <input className="field" value={rep.topicWords.join("、")} onChange={(e) => setReport({ topicWords: parseLines(e.target.value) })} />
          </Field>
          <Field label="下一期期号" group className="md:col-span-2">
            <div className="flex flex-wrap gap-4">
              {(Object.keys(REPORT_KIND_TEXT) as ReportKind[]).map((k) => (
                <label key={k} className="flex items-center gap-2 text-[14px]">
                  {REPORT_KIND_TEXT[k]}
                  <NumberInput label={`${REPORT_KIND_TEXT[k]}下一期期号`} value={rep.issueNext[k]} onChange={(v) => setReport({ issueNext: { ...rep.issueNext, [k]: Math.max(v, 1) } })} />
                </label>
              ))}
            </div>
          </Field>
          <Field label="定时生成" group hint="生成好的报告在「报告中心」下载；到点时如果 AI 研判还没做完，数字以当时为准，可以「重新生成」" className="md:col-span-2">
            <div className="flex flex-wrap items-center gap-x-5 gap-y-2 text-[14px]">
              {(["daily", "weekly", "monthly"] as const).map((k) => (
                <label key={k} className="flex items-center gap-2">
                  <Toggle checked={rep.schedule[k]} onChange={(v) => setReport({ schedule: { ...rep.schedule, [k]: v } })} label={`定时生成${REPORT_KIND_TEXT[k]}`} />
                  {k === "daily" ? "每天生成前一天的日报" : k === "weekly" ? "每周生成上一周的周报" : "每月 1 日生成上月的月报"}
                </label>
              ))}
              <label className="flex items-center gap-2">
                时间
                <select className="field !h-8 !w-auto !py-0" value={rep.schedule.hour} onChange={(e) => setReport({ schedule: { ...rep.schedule, hour: Number(e.target.value) } })}>
                  {Array.from({ length: 24 }, (_, h) => (
                    <option key={h} value={h}>
                      {String(h).padStart(2, "0")}:00
                    </option>
                  ))}
                </select>
              </label>
              <label className="flex items-center gap-2">
                周报在
                <select className="field !h-8 !w-auto !py-0" value={rep.schedule.weekday} onChange={(e) => setReport({ schedule: { ...rep.schedule, weekday: Number(e.target.value) } })}>
                  {["周一", "周二", "周三", "周四", "周五", "周六", "周日"].map((w, i) => (
                    <option key={w} value={i + 1}>
                      {w}
                    </option>
                  ))}
                </select>
              </label>
            </div>
          </Field>
          <Field label="报告统计哪些项目" group hint="不勾选 = 全部项目；同一篇被几个项目收录只算一次" className="md:col-span-2">
            <div className="flex flex-wrap gap-x-4 gap-y-1.5">
              {projects.map((p) => (
                <label key={p.id} className="inline-flex items-center gap-1.5 text-[14px]">
                  <input
                    type="checkbox"
                    checked={rep.projectIds?.includes(p.id) ?? false}
                    onChange={(e) => {
                      const cur = new Set(rep.projectIds ?? []);
                      if (e.target.checked) cur.add(p.id);
                      else cur.delete(p.id);
                      setReport({ projectIds: cur.size ? [...cur] : null });
                    }}
                  />
                  {p.name}
                </label>
              ))}
            </div>
          </Field>
        </div>
      </Panel>

      <Panel title="统计口径">
        <div className="space-y-4">
          <label className="flex items-center gap-3 text-[14px]">
            <Toggle checked={r.interactionsIncludeLikes} onChange={(v) => setRules({ interactionsIncludeLikes: v })} label="互动量计入点赞" />
            互动量计入点赞（开：点赞 + 评论 + 转发 + 收藏，与以往报告一致；关：转发 + 评论 + 收藏）。阅读量统一指阅读 / 曝光 / 播放量；平台没有的数据按 0 计。
          </label>
          <div className="space-y-2">
            <p className="text-[14px] font-medium">舆情等级（负面内容，采集时的单平台数据达到任一项）</p>
            <Threshold name="Ⅰ级·重大扩散（特级）" value={r.levels.l1} onChange={(v) => setRules({ levels: { ...r.levels, l1: v } })} />
            <Threshold name="Ⅱ级·区内突发（一级）" value={r.levels.l2} onChange={(v) => setRules({ levels: { ...r.levels, l2: v } })} />
            <p className="text-[13px] text-ink-2">低于Ⅱ级阈值的为Ⅲ级（隐性潜在风险）；只在下列渠道出现的为Ⅳ级（文旅服务诉求）；正面内容为「正面典型」。</p>
            <div className="flex flex-wrap gap-x-4 gap-y-1.5">
              {PLATFORMS.map((p) => (
                <label key={p} className="inline-flex items-center gap-1.5 text-[14px]">
                  <input
                    type="checkbox"
                    checked={r.levels.routinePlatforms.includes(p)}
                    onChange={(e) => setRules({ levels: { ...r.levels, routinePlatforms: e.target.checked ? [...r.levels.routinePlatforms, p] : r.levels.routinePlatforms.filter((x) => x !== p) } })}
                  />
                  {PLATFORM_LABEL[p]}
                </label>
              ))}
            </div>
          </div>
          <div className="space-y-2">
            <p className="text-[14px] font-medium">重磅稿件（官方媒体发布，满足任一项；详情里可以人工改）</p>
            <label className="flex items-center gap-3 text-[14px]">
              <Toggle checked={r.heavy.frontPage} onChange={(v) => setRules({ heavy: { ...r.heavy, frontPage: v } })} label="头版稿件算重磅" />
              报纸头版（01 版）稿件
            </label>
            <div className="flex flex-wrap items-center gap-2 text-[14px]">
              阅读 ≥ <NumberInput label="重磅阅读量" value={r.heavy.reads} onChange={(v) => setRules({ heavy: { ...r.heavy, reads: v } })} />
              互动 ≥ <NumberInput label="重磅互动量" value={r.heavy.interactions} onChange={(v) => setRules({ heavy: { ...r.heavy, interactions: v } })} />
              转发 ≥ <NumberInput label="重磅转发量" value={r.heavy.shares} onChange={(v) => setRules({ heavy: { ...r.heavy, shares: v } })} />
              全网转载 ≥ <NumberInput label="重磅转载量" value={r.heavy.reprints} onChange={(v) => setRules({ heavy: { ...r.heavy, reprints: v } })} />
              <span className="text-ink-3">（填 0 表示不按这一项）</span>
            </div>
          </div>
        </div>
      </Panel>

      <Panel title="官方媒体库">
        <p className="mb-3 max-w-[62em] text-[14px] text-ink-2">识别「发布媒体」：原文链接的域名属于某家媒体，或作者 / 账号名等于（或以之开头）某个名称。专报按这里的媒体统计；需求点名的六家默认在最前面。</p>
        <MediaTable media={draft.media} onChange={(m) => setDraft({ ...draft, media: m })} defaults={data.defaultMedia} />
      </Panel>

      <Panel title="自定义地市词">
        <p className="mb-3 max-w-[62em] text-[14px] text-ink-2">
          系统内置了七地市的县区、主要景区、寺庙、节庆和交通节点（取自关键词库），关键词库里标了所在地市的词也会用上。这里补充其它地名（乡镇、村、新景区、别称），一行一个。
        </p>
        <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
          {REGIONS.map((reg: Region) => (
            <Field key={reg} label={REGION_FULL[reg]}>
              <textarea className="field text-[13px]" rows={2} value={lines(draft.regionTerms[reg])} onChange={(e) => setDraft({ ...draft, regionTerms: { ...draft.regionTerms, [reg]: parseLines(e.target.value) } })} />
            </Field>
          ))}
        </div>
      </Panel>
    </div>
  );
}
