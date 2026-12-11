import { useState } from "react";
import { CircleAlert, ExternalLink, FileText, Plus, Presentation, TriangleAlert } from "lucide-react";
import type { OverviewResponse, ProjectView } from "../../../shared/types.ts";
import { useApi } from "../lib/hooks.ts";
import { daysUntil, fmtAgo, fmtNum, fmtTime, todayLabel } from "../lib/format.ts";
import { navigate } from "../lib/router.ts";
import { Waveform } from "../charts.tsx";
import { Button, ErrorNote, OriginLink, Panel, RiskTag, Spinner, StatusMark, STATUS_META, ToneSwatch, cx, projectStatus, toneOf, ScoreTile, type ProjectStatus } from "../ui.tsx";
import { GenerateBriefDialog, LatestBriefPanel } from "./Briefs.tsx";
import { enterDisplayMode } from "./Display.tsx";

export function Overview() {
  const { data, error, reload } = useApi<OverviewResponse>("/api/overview", { refreshMs: 30_000 });
  const [briefOpen, setBriefOpen] = useState(false);
  if (!data) return error ? <ErrorNote message={error} onRetry={() => void reload()} /> : <Spinner />;
  if (!data.projects.length) return <FirstRun ai={data.health.aiReady} />;

  const groups = new Map<ProjectStatus, ProjectView[]>();
  for (const p of data.projects) {
    const s = projectStatus(p);
    groups.set(s, [...(groups.get(s) ?? []), p]);
  }
  const attention = (groups.get("alert")?.length ?? 0) + (groups.get("watch")?.length ?? 0);
  const t = data.totals;

  return (
    <div className="max-w-[1360px]">
      <header className="mb-6">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <p className="text-[13px] text-ink-3">{todayLabel()}</p>
            <h1 className="mt-1 mb-2 text-[26px] leading-snug font-bold">总览</h1>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button icon={<Presentation className="size-4" aria-hidden />} onClick={enterDisplayMode} title="隐藏菜单、定时自动刷新，适合会议投屏或副屏常驻">
              展示模式
            </Button>
            <Button icon={<FileText className="size-4" aria-hidden />} onClick={() => setBriefOpen(true)}>
              生成简报
            </Button>
          </div>
        </div>
        <p className="max-w-[48em] text-[16px] leading-relaxed text-ink-2">
          过去 24 小时新增 <Strong>{fmtNum(t.last24h)}</Strong> 条舆情，其中差评 <Strong tone={t.negative24h ? "neg" : undefined}>{fmtNum(t.negative24h)}</Strong> 条。
          {attention ? (
            <>
              {" "}
              <Strong>{attention}</Strong> 个项目近 7 天有差评，需要关注。
            </>
          ) : (
            " 所有项目近 7 天都没有差评。"
          )}
          {t.pendingAi > 0 && (
            <>
              {" "}
              还有 <Strong>{fmtNum(t.pendingAi)}</Strong> 条等待 AI 研判。
            </>
          )}
        </p>
      </header>

      <Notices data={data} />

      <div className="grid grid-cols-1 gap-6 xl:grid-cols-[minmax(0,1fr)_340px]">
        <div className="space-y-6">
          {(["alert", "watch", "calm", "off"] as ProjectStatus[]).map((s) => {
            const list = groups.get(s);
            if (!list?.length) return null;
            return (
              <section key={s} aria-labelledby={`g-${s}`}>
                <h2 id={`g-${s}`} className="mb-2 flex items-center gap-2 text-[15px] font-semibold">
                  <StatusMark status={s} withText={false} />
                  {STATUS_META[s].text}
                  <span className="text-[13px] font-normal text-ink-3">
                    {STATUS_META[s].hint}，{list.length} 个
                  </span>
                </h2>
                <ul className="list-none divide-y divide-line overflow-hidden rounded-lg border border-line bg-panel p-0">
                  {list.map((p) => (
                    <ProjectRow key={p.id} p={p} />
                  ))}
                </ul>
              </section>
            );
          })}
        </div>

        <aside className="space-y-6">
          <LatestBriefPanel />
          <Panel title="最新差评" bodyClass="p-0">
            {data.latestNegative.length ? (
              <ul className="list-none divide-y divide-line p-0">
                {data.latestNegative.map((m) => (
                  <li key={m.id} className="flex gap-3 px-4 py-3">
                    <ScoreTile tone={toneOf(m)} score={m.effective.score} size="sm" />
                    <div className="min-w-0 flex-1">
                      <OriginLink url={m.item.url} className="line-clamp-2 font-medium text-ink no-underline hover:underline">
                        {m.item.title}
                      </OriginLink>
                      <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[12px] text-ink-3">
                        <a href={`#/p/${m.projectId}?label=negative`} className="text-ink-2 no-underline hover:underline">
                          {m.projectName}
                        </a>
                        <span>{m.item.siteName || m.item.sourceName}</span>
                        <span>{fmtAgo(m.item.publishedAt ?? m.matchedAt)}</span>
                        <RiskTag risk={m.ai.risk} />
                      </div>
                    </div>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="px-4 py-4 text-[13px] text-ink-2">近 7 天没有差评。</p>
            )}
          </Panel>
          <Health data={data} />
        </aside>
      </div>
      <GenerateBriefDialog open={briefOpen} onClose={() => setBriefOpen(false)} projectId={null} />
    </div>
  );
}

function Strong({ children, tone }: { children: React.ReactNode; tone?: "neg" }) {
  return (
    <span className="num inline-flex items-baseline gap-1 font-semibold text-ink">
      {tone === "neg" && <ToneSwatch tone="negative" />}
      {children}
    </span>
  );
}

function ProjectRow({ p }: { p: ProjectView }) {
  const w = p.stats.week;
  return (
    <li className="grid grid-cols-1 gap-x-6 gap-y-3 px-4 py-3.5 md:grid-cols-[minmax(0,1.2fr)_minmax(180px,1fr)_auto] md:items-center">
      <div className="min-w-0">
        <div className="flex items-center gap-2">
          <a href={`#/p/${p.id}`} className="truncate text-[16px] font-semibold text-ink no-underline hover:underline">
            {p.name}
          </a>
          {p.running && <span className="text-[12px] text-ink-3">采集中</span>}
        </div>
        <p className="mt-0.5 truncate text-[13px] text-ink-3">
          {p.lastRunAt ? `${fmtAgo(p.lastRunAt)}采集` : "还没采集过"}
          {p.nextRunAt && p.enabled ? `，下次 ${fmtTime(p.nextRunAt)}` : ""}
          {p.lastStatus === "failed" && <span className="text-high">，上次失败</span>}
        </p>
        {p.stats.lastNegative && (
          <a href={`#/p/${p.id}?label=negative`} className="mt-1.5 flex items-start gap-1.5 text-[13px] text-ink-2 no-underline hover:text-ink">
            <CircleAlert className="mt-0.5 size-3.5 shrink-0 text-neg" aria-hidden />
            <span className="line-clamp-1">最新差评：{p.stats.lastNegative.title}</span>
          </a>
        )}
      </div>
      <div className="min-w-0">
        {p.stats.daily.some((d) => d.positive + d.neutral + d.negative + d.pending > 0) ? (
          <Waveform daily={p.stats.daily} compact height={40} label={`${p.name} 近 14 天口碑`} />
        ) : (
          <p className="text-[13px] text-ink-3">近 14 天没有舆情</p>
        )}
      </div>
      <dl className="grid grid-cols-4 gap-x-4 text-[13px] md:min-w-[260px]">
        <Stat label="差评" value={w.negative} tone="negative" />
        <Stat label="好评" value={w.positive} tone="positive" />
        <Stat label="中评" value={w.neutral} tone="neutral" />
        <Stat label="24 小时" value={p.stats.last24h} />
      </dl>
    </li>
  );
}

function Stat({ label, value, tone }: { label: string; value: number; tone?: "negative" | "positive" | "neutral" }) {
  return (
    <div>
      <dt className="flex items-center gap-1 text-[12px] text-ink-3">
        {tone && <ToneSwatch tone={tone} />}
        {label}
      </dt>
      <dd className={cx("num text-[18px] leading-tight font-semibold", value ? "text-ink" : "text-ink-3")}>{fmtNum(value)}</dd>
    </div>
  );
}

function Notices({ data }: { data: OverviewResponse }) {
  const notes: { text: string; href: string; action: string; critical?: boolean }[] = [];
  // 未恢复的系统预警（最多列 3 条，其余合并）
  const alerts = data.health.alerts;
  for (const a of alerts.slice(0, 3)) notes.push({ text: `${a.level === "critical" ? "系统预警" : "系统提醒"}：${a.title}（${fmtAgo(a.openedAt)}开始）`, href: `#${a.path}`, action: "去处理", critical: a.level === "critical" });
  if (alerts.length > 3) notes.push({ text: `还有 ${alerts.length - 3} 条系统预警没有恢复。`, href: "#/settings/brief", action: "查看全部" });
  if (!data.health.aiReady) notes.push({ text: "AI 还没配置，舆情只采集不研判。填好 DeepSeek 密钥后会自动补上情感分。", href: "#/settings/ai", action: "去配置 AI" });
  else if (data.health.aiDegraded) notes.push({ text: `AI 研判已降级：${data.health.aiDegraded}。冷却期满后会自动再试主模型。`, href: "#/settings/ai", action: "查看模型状态" });
  if (!data.health.scheduler) notes.push({ text: "定时采集没有开启（ENABLE_SCHEDULER=false），只能手动点「立即采集」。", href: "#/settings/collect", action: "查看设置" });
  if (!notes.length) return null;
  return (
    <div className="mb-6 space-y-2">
      {notes.map((n) => (
        <div key={n.text} className={cx("flex flex-wrap items-center gap-3 rounded-lg border px-4 py-2.5 text-[14px]", n.critical ? "border-high/50 bg-high/6" : "border-mid/50 bg-mid/8")}>
          {n.critical ? <TriangleAlert className="size-4 shrink-0 text-high" aria-hidden /> : <CircleAlert className="size-4 shrink-0 text-mid" aria-hidden />}
          <span className="flex-1">{n.text}</span>
          <a href={n.href} className="font-medium text-ink underline-offset-2 hover:underline">
            {n.action}
          </a>
        </div>
      ))}
    </div>
  );
}

function Health({ data }: { data: OverviewResponse }) {
  const h = data.health;
  const collectorOk = h.collector.total > 0 ? h.collector.online === h.collector.total : false;
  const collectorText = !h.collector.lastSeenAt
    ? "未连接（抖音、小红书、黑猫投诉、携程点评需要它）"
    : h.collector.total > 1
      ? `${h.collector.online}/${h.collector.total} 台在线，${fmtAgo(h.collector.lastSeenAt)}连接`
      : `${h.collector.online ? "在线" : "离线"}，${fmtAgo(h.collector.lastSeenAt)}连接`;
  return (
    <Panel title="运行状态">
      <dl className="space-y-2.5 text-[13px]">
        <Row label="AI 研判" ok={h.aiReady && !h.aiDegraded} value={!h.aiReady ? "未配置" : h.aiDegraded ? `${h.aiModel ?? "主模型"}（冷却中，备用接替）` : h.aiModel ?? "已就绪"} href="#/settings/ai" />
        <Row label="定时采集" ok={h.scheduler} value={h.scheduler ? "运行中" : "未开启"} />
        <Row label="本机采集器" ok={collectorOk} value={collectorText} href="#/settings/collector" />
        {h.weibo && <WeiboRow w={h.weibo} />}
      </dl>
      {h.failingSources.length > 0 && (
        <div className="mt-4 border-t border-line pt-3">
          <p className="mb-2 text-[13px] font-medium">需要处理的信息源</p>
          <ul className="list-none space-y-1.5 p-0 text-[13px]">
            {h.failingSources.map((s) => (
              <li key={s.id}>
                <a href={`#/sources/${encodeURIComponent(s.id)}`} className="font-medium text-ink no-underline hover:underline">
                  {s.name}
                </a>
                <span className="ml-2 text-ink-3">{s.error}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </Panel>
  );
}

/** 微博账号：失效、访客身份、快到期（7 天内）时提醒 */
function WeiboRow({ w }: { w: NonNullable<OverviewResponse["health"]["weibo"]> }) {
  const c = w.check;
  const left = w.expiresAt ? daysUntil(w.expiresAt) : null;
  let ok = false;
  let value: string;
  if (left !== null && left <= 0) value = "Cookie 已过期";
  else if (!c) value = "还没测试连接";
  else if (!c.ok) value = "Cookie 已失效";
  else if (c.loggedIn === false) value = "访客身份，建议换登录 Cookie";
  else if (left !== null && left <= 7) value = `${left} 天后到期`;
  else {
    ok = true;
    value = c.nickname ?? "正常";
  }
  return <Row label="微博账号" ok={ok} value={value} href="#/settings/accounts" />;
}

function Row({ label, ok, value, href }: { label: string; ok: boolean; value: string; href?: string }) {
  return (
    <div className="flex items-baseline justify-between gap-3">
      <dt className="text-ink-2">{label}</dt>
      <dd className="flex items-center gap-1.5 text-right">
        <span aria-hidden className={cx("inline-block size-2 rounded-full", ok ? "bg-ok" : "bg-mid")} />
        {href && !ok ? (
          <a href={href} className="text-ink underline-offset-2 hover:underline">
            {value}
          </a>
        ) : (
          <span>{value}</span>
        )}
      </dd>
    </div>
  );
}

function FirstRun({ ai }: { ai: boolean }) {
  return (
    <div className="max-w-[760px] py-6">
      <h1 className="text-[26px] font-bold">开始监测第一个景区</h1>
      <p className="mt-2 text-[16px] leading-relaxed text-ink-2">每个景区（或文旅项目）建一个项目。系统会按设定的周期，拿项目关键词去 360 新闻、B 站、微博等信息源搜索，把相关内容存下来并逐条研判情感。</p>
      <ol className="mt-6 list-decimal space-y-4 pl-5 text-[15px] leading-relaxed">
        <li>
          <strong>新建项目</strong>：填景区名称和关键词（全称、简称、英文名都可以）。四川的景区可以勾选「四川主流媒体」专属源。
        </li>
        <li>
          <strong>配置 AI</strong>：{ai ? "已配置，研判会自动进行。" : "在设置里选择 DeepSeek 并填写密钥，AI 才会给每条内容打 1–5 分。"}
          {!ai && (
            <a href="#/settings/ai" className="ml-1 inline-flex items-center gap-0.5 text-ink underline-offset-2 hover:underline">
              去设置 <ExternalLink className="size-3" aria-hidden />
            </a>
          )}
        </li>
        <li>
          <strong>看结果</strong>：保存后立即采集一轮，之后每 5 小时一次。差评和高风险内容会出现在总览最上面。
        </li>
      </ol>
      <div className="mt-7">
        <Button variant="primary" icon={<Plus className="size-4" aria-hidden />} onClick={() => navigate("/new")}>
          新建项目
        </Button>
      </div>
    </div>
  );
}
