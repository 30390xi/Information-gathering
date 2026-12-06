/**
 * 简报的三种文本：
 *   - Markdown 全文：复制、下载、开放接口；带表格；
 *   - 群消息版：企业微信 / 钉钉 / 飞书群机器人。篇幅有限（企业微信 4096 字节）、不用表格，只放要点和「查看完整简报」链接；
 *   - 纯文本版：粘贴到微信、短信等不支持 Markdown 的地方。
 */
import { BRIEF_TRIGGER_TEXT, PLATFORM_LABEL, RISK_LABEL, type BriefContent, type BriefCounts, type BriefPeriod, type BriefScope, type BriefTrigger } from "../../shared/types.ts";
import { beijingDateTime, rangeText, type BriefWindow } from "./period.ts";

export type BriefMeta = {
  id: number;
  title: string;
  scope: BriefScope;
  period: BriefPeriod;
  window: BriefWindow;
  generatedAt: string;
  trigger: BriefTrigger;
  aiModel: string | null;
};

/** 抓来的标题里可能带 Markdown 符号：换成全角，表格里的竖线也一样 */
export function mdText(s: string): string {
  return s
    .replace(/\s+/g, " ")
    .trim()
    .replace(/\[/g, "【")
    .replace(/\]/g, "】")
    .replace(/\|/g, "｜")
    .replace(/\*/g, "＊")
    .replace(/_/g, "＿")
    .replace(/`/g, "'")
    .replace(/</g, "‹")
    .replace(/>/g, "›")
    .replace(/^#/, "＃");
}

export function mdUrl(url: string): string {
  return url.replace(/ /g, "%20").replace(/\(/g, "%28").replace(/\)/g, "%29").replace(/</g, "%3C").replace(/>/g, "%3E");
}

/** 声量环比：↑23% / ↓15% / 持平；上期为 0 时给绝对增量 */
export function pctChange(cur: number, prev: number): string {
  if (!prev) return cur ? `+${cur}` : "持平";
  const p = Math.round(((cur - prev) / prev) * 100);
  return p === 0 ? "持平" : p > 0 ? `↑${p}%` : `↓${-p}%`;
}

/** 条数变化：+4 / -2 / 持平 */
export function countChange(cur: number, prev: number): string {
  const d = cur - prev;
  return d === 0 ? "持平" : d > 0 ? `+${d}` : `${d}`;
}

function scoreChange(cur: number | null, prev: number | null): string {
  if (cur === null || prev === null) return "–";
  const d = Math.round((cur - prev) * 10) / 10;
  return d === 0 ? "持平" : d > 0 ? `+${d.toFixed(1)}` : d.toFixed(1);
}

const score = (v: number | null) => (v === null ? "–" : v.toFixed(1));
const shortTime = (iso: string) => beijingDateTime(iso).slice(5);
const CN_NUM = ["一", "二", "三", "四", "五", "六", "七", "八"];

function notes(meta: BriefMeta, c: BriefContent): string[] {
  const out = ["按内容发布时间统计，已剔除判为与项目无关和人工删除的内容；情感以人工校正为准，其次为 AI 研判。"];
  if (meta.window.partial) out.push("统计区间还没结束，数字会继续增加。");
  if (c.current.pending) out.push(`统计区间内还有 ${c.current.pending} 条内容等待 AI 研判，相关数字可能变化。`);
  if (c.aiError) out.push(c.aiError);
  return out;
}

/* ------------------------------------------------------------------ *
 * Markdown 全文
 * ------------------------------------------------------------------ */

export function renderMarkdown(meta: BriefMeta, c: BriefContent): string {
  const L: string[] = [];
  let n = 0;
  const section = (title: string) => L.push(`## ${CN_NUM[n++] ?? n}、${title}`, "");
  const writer = c.writer === "ai" ? `AI（${meta.aiModel ?? "大模型"}）` : "规则生成";

  L.push(`# ${meta.title}`, "");
  L.push(`> 统计区间：${rangeText(meta.window)}（北京时间）｜对比：${c.compareText}  `);
  L.push(`> 生成时间：${beijingDateTime(meta.generatedAt)}（${BRIEF_TRIGGER_TEXT[meta.trigger]}）｜撰写：${writer}`, "");

  section("总体态势");
  L.push(`**${mdText(c.headline)}**`, "");
  if (c.overview) L.push(mdText(c.overview), "");
  const cur = c.current;
  const prev = c.previous;
  const row = (label: string, a: string | number, b: string | number, d: string) => L.push(`| ${label} | ${a} | ${b} | ${d} |`);
  L.push(`| 指标 | 本期 | ${c.compareText} | 变化 |`, "|---|---:|---:|---:|");
  row("声量", cur.total, prev.total, pctChange(cur.total, prev.total));
  row("好评", cur.positive, prev.positive, countChange(cur.positive, prev.positive));
  row("中评", cur.neutral, prev.neutral, countChange(cur.neutral, prev.neutral));
  row("差评", cur.negative, prev.negative, countChange(cur.negative, prev.negative));
  if (cur.pending || prev.pending) row("待研判", cur.pending, prev.pending, countChange(cur.pending, prev.pending));
  row("高风险", cur.highRisk, prev.highRisk, countChange(cur.highRisk, prev.highRisk));
  row("平均分", score(cur.avgScore), score(prev.avgScore), scoreChange(cur.avgScore, prev.avgScore));
  L.push("");
  if (c.platforms.length) {
    L.push(`平台分布：${c.platforms.slice(0, 8).map((p) => `${PLATFORM_LABEL[p.platform]} ${p.count}${p.negative ? `（差评 ${p.negative}）` : ""}`).join("、")}`, "");
  }
  if (c.daily.length) {
    L.push(`每日声量：${c.daily.map((d) => `${Number(d.day.slice(5, 7))}/${Number(d.day.slice(8))} ${d.positive + d.neutral + d.negative + d.pending}${d.negative ? `（差评 ${d.negative}）` : ""}`).join("、")}`, "");
  }

  if (meta.scope === "all") {
    section("各景区声量变化");
    if (!c.projects.length) L.push("暂无项目。", "");
    else {
      L.push("| 景区 | 声量 | 环比 | 差评 | 差评变化 | 高风险 | 平均分 |", "|---|---:|---:|---:|---:|---:|---:|");
      for (const p of c.projects) {
        L.push(`| ${mdText(p.name)} | ${p.current.total} | ${pctChange(p.current.total, p.previous.total)} | ${p.current.negative} | ${countChange(p.current.negative, p.previous.negative)} | ${p.current.highRisk} | ${score(p.current.avgScore)} |`);
      }
      L.push("");
    }
  }

  section("核心负面事件 Top 3");
  if (!c.events.length) L.push("本期没有负面事件。", "");
  c.events.forEach((e, i) => {
    L.push(`### ${i + 1}. ${mdText(e.title)}`, "");
    L.push(`- ${[e.projectName && `项目：${mdText(e.projectName)}`, `风险：${RISK_LABEL[e.level]}`, `相关内容：${e.count} 条`].filter(Boolean).join("｜")}`);
    if (e.summary) L.push(`- 概况：${mdText(e.summary)}`);
    if (e.suggestion) L.push(`- 建议：${mdText(e.suggestion)}`);
    if (e.refs.length) {
      L.push("- 原文：");
      // 手动补录时只贴了标题和正文的没有链接，只写标题
      for (const r of e.refs) L.push(`  - ${r.url ? `[${mdText(r.title)}](${mdUrl(r.url)})` : mdText(r.title)}（${mdText(r.source)} · ${shortTime(r.publishedAt)}）`);
    }
    L.push("");
  });

  section("高频槽点");
  if (!c.complaints.length) L.push("本期没有差评。", "");
  else {
    L.push("| 槽点 | 差评数 | 占比 | 较上期 | 典型反映 |", "|---|---:|---:|---:|---|");
    for (const x of c.complaints) L.push(`| ${mdText(x.category)} | ${x.count} | ${Math.round(x.share * 100)}% | ${countChange(x.count, x.previous)} | ${mdText(x.points) || "–"} |`);
    L.push("");
  }

  section("应对建议");
  if (!c.suggestions.length) L.push("本期没有需要特别处置的问题，保持日常监测即可。", "");
  c.suggestions.forEach((s, i) => L.push(`${i + 1}. ${mdText(s)}`));
  if (c.suggestions.length) L.push("");

  L.push("---", "", ...notes(meta, c).map((t) => `- ${mdText(t)}`));
  return `${L.join("\n").replace(/\n{3,}/g, "\n\n").trim()}\n`;
}

/* ------------------------------------------------------------------ *
 * 群消息版与纯文本版
 * ------------------------------------------------------------------ */

export type ChatOptions = {
  flavor: "markdown" | "plain";
  /** 「查看完整简报」的链接；没有配置系统访问地址时为空 */
  link: string | null;
  /** 是否把标题写进正文（飞书卡片的标题在卡片头里，不用重复） */
  withTitle?: boolean;
  /** 字节上限（企业微信 markdown 最长 4096 字节）；超出时逐级精简，最后截断 */
  maxBytes?: number;
};

function countsLine(cur: BriefCounts, prev: BriefCounts): string {
  const parts = [`声量 ${cur.total} 条（${pctChange(cur.total, prev.total)}）`, `差评 ${cur.negative} 条（${countChange(cur.negative, prev.negative)}）`];
  if (cur.highRisk) parts.push(`高风险 ${cur.highRisk} 条`);
  return parts.join(" · ");
}

/** level 越大越精简：0 完整，1 少列项目、去掉槽点说明，2 去掉事件概况、建议只留 3 条，3 只留最关键的 */
function chatLines(meta: BriefMeta, c: BriefContent, o: ChatOptions, level: number): string[] {
  const md = o.flavor === "markdown";
  const bold = (s: string) => (md ? `**${s}**` : `【${s}】`);
  const L: string[] = [];
  if (o.withTitle !== false) L.push(md ? `**${mdText(meta.title)}**` : meta.title);
  L.push(`${rangeText(meta.window)} · 对比${c.compareText}`, "");
  L.push(bold("总体态势"), md ? mdText(c.headline) : c.headline, countsLine(c.current, c.previous), "");

  if (meta.scope === "all" && c.projects.length) {
    const limit = [8, 5, 5, 3][level] ?? 3;
    L.push(bold("各景区声量"));
    for (const p of c.projects.slice(0, limit)) {
      L.push(`- ${md ? mdText(p.name) : p.name}：${p.current.total} 条（${pctChange(p.current.total, p.previous.total)}），差评 ${p.current.negative}${p.current.highRisk ? `，高风险 ${p.current.highRisk}` : ""}`);
    }
    if (c.projects.length > limit) L.push(`- 其余 ${c.projects.length - limit} 个项目见完整简报`);
    L.push("");
  }

  L.push(bold("核心负面事件"));
  if (!c.events.length) L.push("本期没有负面事件。");
  c.events.forEach((e, i) => {
    const tags = [e.projectName, `${RISK_LABEL[e.level]}风险`, e.count > 1 ? `${e.count} 条` : null].filter(Boolean).join(" · ");
    const ref = e.refs[0];
    if (md) L.push(`${i + 1}. ${ref?.url && level < 3 ? `[${mdText(e.title)}](${mdUrl(ref.url)})` : mdText(e.title)}（${tags}）`);
    else L.push(`${i + 1}. ${e.title}（${tags}）`);
    if (e.summary && level < 2) L.push(`   ${md ? mdText(e.summary) : e.summary}`);
    if (!md && ref?.url && level < 3) L.push(`   ${ref.url}`);
  });
  L.push("");

  if (c.complaints.length) {
    L.push(bold("高频槽点"));
    if (level === 0) for (const x of c.complaints.slice(0, 5)) L.push(`- ${x.category} ${x.count} 条${x.points ? `：${md ? mdText(x.points) : x.points}` : ""}`);
    else L.push(c.complaints.slice(0, 5).map((x) => `${x.category} ${x.count} 条`).join(" · "));
    L.push("");
  }

  if (c.suggestions.length) {
    L.push(bold("应对建议"));
    c.suggestions.slice(0, level >= 2 ? 3 : 5).forEach((s, i) => L.push(`${i + 1}. ${md ? mdText(s) : s}`));
    L.push("");
  }

  if (c.current.pending) L.push(`注：还有 ${c.current.pending} 条内容等待 AI 研判，数字可能变化。`);
  if (o.link) L.push(md ? `[查看完整简报](${mdUrl(o.link)})` : `完整简报：${o.link}`);
  return L;
}

const bytes = (s: string) => Buffer.byteLength(s, "utf8");

export function renderChat(meta: BriefMeta, c: BriefContent, o: ChatOptions): string {
  const join = (lines: string[]) => lines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
  for (const level of [0, 1, 2, 3]) {
    const text = join(chatLines(meta, c, o, level));
    if (!o.maxBytes || bytes(text) <= o.maxBytes) return text;
  }
  // 还是太长：从后往前删行，保留结尾的链接
  const lines = chatLines(meta, c, o, 3);
  const tail = o.link ? lines.pop()! : null;
  const more = "……（内容较长，完整简报请在系统中查看）";
  while (lines.length > 1 && bytes(join([...lines, more, ...(tail ? [tail] : [])])) > o.maxBytes!) lines.pop();
  let text = join([...lines, more, ...(tail ? [tail] : [])]);
  while (bytes(text) > o.maxBytes!) text = text.slice(0, -1);
  return text;
}

/** 钉钉的 Markdown 里单个换行不一定换行：每行之间空一行 */
export function dingtalkText(chat: string): string {
  return chat
    .split("\n")
    .filter((l) => l.trim())
    .join("\n\n");
}
