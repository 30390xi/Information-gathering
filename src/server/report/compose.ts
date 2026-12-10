/**
 * 报告内容 = 系统统计的数字和表格 + 大模型写的分析研判（没配 AI 或调用失败时按规则写）。
 *
 * 数字一律由系统算：导语里的条数、占比、环比，表格里的阅读量、互动量、转发量，都不经过模型。
 * 模型只写「重点舆情问题分析」「风险研判」「工作建议」这些文字，而且只能依据给它的条目（标题、概要、传播数据），
 * 不得编造数字和事实；每条分析都对应系统列出的某一条舆情。
 */
import { aiReady, getAiSettings, type AiSettings } from "../settings.ts";
import { chatCompletion, usageOfError } from "../ai/client.ts";
import { recordAiUsage, type TokenUsage } from "../ai/usage.ts";
import { fmtCount } from "../tibet/metrics.ts";
import { DEFAULT_SPECIAL_MEDIA } from "../tibet/media.ts";
import { getTibetSettings } from "../tibet/settings.ts";
import { shiftDay } from "../brief/period.ts";
import { beijingDay } from "../collect/projects.ts";
import {
  channelStats,
  countsIn,
  dedupeTitles,
  mediaStats,
  monthStats,
  noticeRows,
  platformStats,
  regionStats,
  regionsWithoutNegatives,
  rowsIn,
  sortByReach,
  sortNegatives,
  topicCounts,
  topicScope,
  type Scope,
} from "./data.ts";
import {
  OPINION_LEVEL_TEXT,
  PLATFORM_LABEL,
  REGIONS,
  REGION_FULL,
  type Region,
  type ReportContent,
  type ReportCounts,
  type ReportKind,
  type ReportParams,
  type ReportRow,
  type ReportSection,
  type ReportStat,
} from "../../shared/types.ts";

export type ReportAiCaller = (prompts: { system: string; user: string }, s: AiSettings) => Promise<{ content: string; model: string; usage?: TokenUsage | null }>;
let aiCaller: ReportAiCaller | null = null;
/** 测试用：替换真实的模型调用 */
export function setReportAiForTest(fn: ReportAiCaller | null): void {
  aiCaller = fn;
}

/* ------------------------------------------------------------------ *
 * 时间区间
 * ------------------------------------------------------------------ */

export const dayStartIso = (day: string) => new Date(`${day}T00:00:00+08:00`).toISOString();
export const dayEndIso = (day: string) => new Date(Date.parse(`${day}T00:00:00+08:00`) + 86_400_000).toISOString();

/** 各类报告的默认区间：日报 = 某一天；周报 = 截至某天的 7 天；月报 = 某天所在的自然月（到月底，没到月底就到这天） */
export function defaultRange(kind: ReportKind, endDay: string): { startDay: string; endDay: string } {
  if (kind === "weekly") return { startDay: shiftDay(endDay, -6), endDay };
  if (kind === "monthly") {
    const start = `${endDay.slice(0, 8)}01`;
    const [y, m] = endDay.split("-").map(Number) as [number, number];
    const next = `${m === 12 ? y + 1 : y}-${String(m === 12 ? 1 : m + 1).padStart(2, "0")}-01`;
    const last = shiftDay(next, -1);
    return { startDay: start, endDay: last };
  }
  return { startDay: endDay, endDay };
}

function previousRange(kind: ReportKind, startDay: string, endDay: string): { startDay: string; endDay: string } | null {
  if (kind === "daily") return { startDay: shiftDay(startDay, -1), endDay: shiftDay(endDay, -1) };
  if (kind === "weekly") return { startDay: shiftDay(startDay, -7), endDay: shiftDay(endDay, -7) };
  if (kind === "monthly") {
    const prevEnd = shiftDay(startDay, -1);
    return { startDay: `${prevEnd.slice(0, 8)}01`, endDay: prevEnd };
  }
  return null;
}

/** 「2026年12月9日」 */
export function cnDay(day: string, withYear = true): string {
  const [y, m, d] = day.split("-");
  return `${withYear ? `${y}年` : ""}${Number(m)}月${Number(d)}日`;
}

export function rangeTextOf(kind: ReportKind, startDay: string, endDay: string): string {
  if (kind === "daily") return `${cnDay(startDay)}00:00:00~${cnDay(endDay)}23:59:59`;
  const sameYear = startDay.slice(0, 4) === endDay.slice(0, 4);
  return `${cnDay(startDay)}至${cnDay(endDay, kind === "special" || !sameYear)}`;
}

export const KIND_TITLE: Record<ReportKind, string> = { daily: "监测日报", weekly: "监测周报", monthly: "监测月报", special: "监测专报" };

/* ------------------------------------------------------------------ *
 * 规则写法（没有 AI 时）
 * ------------------------------------------------------------------ */

const pct = (n: number, total: number) => (total ? `${((n / total) * 100).toFixed(2)}%` : "0.00%");

function changeText(cur: number, prev: number, unit: string): string {
  if (!prev) return cur ? `较${unit}有所增加` : `与${unit}持平`;
  const p = ((cur - prev) / prev) * 100;
  if (Math.abs(p) < 3) return `与${unit}基本持平`;
  return `较${unit}${Math.abs(p) < 15 ? "小幅" : "明显"}${p > 0 ? "上升" : "下降"}`;
}

function toneText(c: ReportCounts): string {
  if (!c.total || c.pending >= c.total) return "平稳";
  const neg = c.negative / c.total;
  const pos = c.positive / c.total;
  if (neg >= 0.1) return "负面信息占比较高，需重点关注";
  if (c.neutral >= c.positive && c.neutral >= c.negative) return pos >= neg ? "平稳，中性信息占主体，整体中性偏正向" : "平稳，中性信息占主体";
  return pos >= neg ? "平稳向好，以正面为主" : "总体平稳";
}

function channelsText(platforms: ReportStat[]): string {
  const names = platforms.slice(0, 5).map((p) => (p.key === "wechat" ? "微信" : p.key === "news" ? "网页" : p.label));
  return names.length ? names.join("、") : "网页、微信、视频";
}

function leadOf(kind: ReportKind, p: ReportParams, dept: string, range: string, c: ReportCounts, prev: ReportCounts | null, platforms: ReportStat[], negatives: ReportRow[]): string {
  const subject = kind === "special" ? `“${p.subject || "官方媒体发布西藏文旅"}”相关舆情` : "西藏文旅相关";
  const head = `${range}，${kind === "daily" || kind === "weekly" ? "监测时段内" : ""}${dept || "监测部门"}${kind === "monthly" ? "共" : ""}捕获${subject}有效信息${c.total}条`;
  const channels = kind === "special" ? "" : `，全面覆盖${channelsText(platforms)}等多类网络渠道`;
  // 还没研判完的单列「待研判」，不混进中性
  const parts = `其中正面舆情${c.positive}条（占比${pct(c.positive, c.total)}）、中性舆情${c.neutral}条（占比${pct(c.neutral, c.total)}）、负面舆情${c.negative}条（占比${pct(c.negative, c.total)}）${
    c.pending ? `、待研判${c.pending}条（占比${pct(c.pending, c.total)}）` : ""
  }`;
  const serious = negatives.filter((r) => r.level === "l1" || r.level === "l2");
  const judged = c.positive + c.neutral + c.negative;
  const dominant = c.positive > c.neutral && c.positive >= c.negative ? "正面" : c.negative > c.positive && c.negative > c.neutral ? "负面" : "中性";
  const tail =
    c.pending > judged
      ? "多数信息尚待 AI 研判，情感结论以研判完成后重新生成的报告为准。"
      : kind === "special"
        ? `全网舆情以${dominant}为主。`
        : `${prev ? `本期舆情总量${changeText(c.total, prev.total, kind === "daily" ? "前一日" : kind === "weekly" ? "上周" : "上月")}，` : ""}整体舆情基调${toneText(c)}；${
          serious.length ? `出现Ⅰ、Ⅱ级负面舆情${serious.length}条，需重点关注、及时处置。` : "未出现涉文旅重大负面事件。"
        }`;
  return `${head}${channels}。${parts}。${tail}`;
}

function topChannelsText(top: ReportStat[], kind: ReportKind): string {
  if (!top.length) return "";
  const names = top.map((t) => t.label);
  const social = top.slice(0, 3).filter((t) => ["抖音", "微信", "微博", "小红书", "快手", "视频号", "今日头条"].includes(t.label)).length;
  return `TOP${top.length}高频报道媒体依次为：${names.join("、")}，${social >= 2 ? `新媒体平台占据主导地位，短视频、社交平台${kind === "daily" ? "是" : "成为"}文旅话题传播核心阵地。` : "新闻网站与新媒体平台共同构成主要传播渠道。"}`;
}

const shortTitle = (t: string) => {
  const s = t.replace(/[#＃]\S+/g, "").replace(/\s+/g, " ").trim() || t;
  return s.length > 28 ? `${s.slice(0, 28)}…` : s;
};

function ruleAnalysis(rows: ReportRow[]): ReportSection[] {
  return rows.slice(0, 8).map((r) => {
    const where = r.region && r.region !== "全域" ? REGION_FULL[r.region] : "";
    const reach =
      r.level === "l1" || r.level === "l2"
        ? "该信息传播量较大，存在进一步扩散发酵的风险，建议相关部门及时核实情况、回应关切。"
        : r.level === "l4"
          ? "属于游客服务诉求类信息，建议属地及相关部门及时核实处理、做好回应。"
          : "目前传播范围有限，但存在被二次转发扩散的可能，需持续跟踪关注。";
    return {
      heading: `${where ? `${where}：` : ""}${shortTitle(r.title)}`,
      body: `${r.summary || r.title}（${PLATFORM_LABEL[r.platform]}，互动量${fmtCount(r.spread.interactions)}${r.spread.reads ? `、阅读量${fmtCount(r.spread.reads)}` : ""}）。${reach}`,
    };
  });
}

function ruleDailyRisks(negatives: ReportRow[], c: ReportCounts): ReportSection[] {
  const short = negatives.slice(0, 6).map((r) => `${shortTitle(r.title)}相关内容的传播扩散风险。`);
  return [
    { heading: "（一）短期风险", body: short.length ? short.join("\n") : "本期未发现需重点关注的短期风险。" },
    {
      heading: "（二）中长期风险",
      body: negatives.length ? "多类零散个案叠加，可能对西藏文旅正面宣传成效形成对冲，需持续做好监测研判和正面引导。" : "整体舆论环境平稳，需持续做好常态化监测与正面宣传。",
    },
    {
      heading: "（三）舆情走势总体判断",
      body: `本期负面占比${pct(c.negative, c.total)}，${negatives.some((r) => r.level === "l1" || r.level === "l2") ? "存在需重点关注的负面舆情，须加强跟踪处置" : "整体舆情态势可控，无涉文旅重大恶性突发事件"}。`,
    },
  ];
}

function ruleSuggestions(negatives: ReportRow[]): ReportSection[] {
  const out: ReportSection[] = [];
  if (negatives.some((r) => r.level === "l1" || r.level === "l2")) out.push({ heading: "一是加强重点舆情处置。", body: "对传播量较大的负面舆情第一时间核实情况，会同属地和相关部门及时回应社会关切，防止发酵扩散。" });
  if (negatives.length) out.push({ heading: "二是压实属地舆情处置责任。", body: "督促各地市文旅部门落实涉旅投诉、网络留言闭环处置，做到早发现、早沟通、早化解。" });
  out.push({ heading: `${out.length ? "三" : "一"}是持续做好正面宣传引导。`, body: "用好优质原创内容和暖心故事，将风光宣传与出行提示、消费科普相结合，持续释放文旅政策宣传效能。" });
  out.push({ heading: `${out.length >= 2 ? "四" : "二"}是强化常态化监测研判。`, body: "持续优化关键词与信息源，做好节假日、旅游旺季等重点时段的舆情监测和预警。" });
  return out;
}

/* ------------------------------------------------------------------ *
 * 大模型撰写
 * ------------------------------------------------------------------ */

const SYSTEM_BASE = [
  "你是西藏文化和旅游厅的舆情分析人员，按党政机关内部舆情报告的文风撰写分析研判。用户给出系统统计好的数据（JSON），请据此写作，只输出 JSON。",
  "要求：只依据给出的条目（标题、概要、地市、平台、传播数据），不得编造数据里没有的事实、数字、人名、处置结果；语言客观、简练、规范，不用网络用语；",
  "表述对象是西藏文旅工作，涉及民族、宗教内容时用词稳妥；不要复述条目里的阅读量、互动量等数字（报告表格里已经列出）。",
].join("\n");

const SCHEMA: Record<ReportKind, string> = {
  daily: [
    "输出字段：",
    "analysis：重点舆情问题分析，对 negatives 中需要关注的条目逐条分析（最多 6 条，按严重程度），每条 {\"ref\":条目index,\"heading\":\"小标题（概括事件与问题，不超过 40 字）\",\"body\":\"2–3 句：事件经过、问题实质、可能的舆论影响（不超过 150 字）\"}；同一件事的多条合并为一条，ref 取最主要的一条；",
    "shortRisks：短期风险，每条一句（不超过 50 字），对应主要负面条目；longRisk：中长期风险，一段话（不超过 120 字）；overall：舆情走势总体判断，1–2 段（不超过 250 字），点明负面舆情各属于哪类风险、当前所处的文旅阶段与需关注的传播场景；",
    "topic：专题（topic 字段给出的）的一句话概括（不超过 40 字），说明主要是哪类信息；没有专题时为空字符串。",
    '格式：{"analysis":[{"ref":0,"heading":"","body":""}],"shortRisks":[""],"longRisk":"","overall":"","topic":""}',
  ].join("\n"),
  weekly: [
    "输出字段：",
    "analysis：重点舆情问题分析（最多 8 条），格式同下；",
    "situation：整体舆情态势，2–3 段（每段不超过 150 字），包括总体判断、正面宣传亮点、主要风险链条与潜在隐患；",
    "suggestions：工作建议 4–5 条，每条 {\"heading\":\"一是……。\",\"body\":\"具体措施（不超过 150 字）\"}；",
    "topic：专题的一句话概括（不超过 40 字）。",
    '格式：{"analysis":[{"ref":0,"heading":"","body":""}],"situation":[""],"suggestions":[{"heading":"","body":""}],"topic":""}',
  ].join("\n"),
  monthly: [
    "输出字段：",
    "overview：月度总体研判 2 段（每段不超过 200 字），第二段概括本月舆情演进的阶段特征；",
    "regionHotspots：分区域负面舆情热点，对 negatives 涉及的每个地市 {\"region\":\"拉萨\",\"points\":[\"小标题：说明（不超过 100 字）\"]}，每个地市最多 5 条；没有负面的地市不输出；",
    "categories：负面舆情归类分析 3–7 类，每类 {\"heading\":\"（一）旅游市场秩序与消费维权类\",\"body\":\"不超过 200 字\"}；",
    "features：本月舆情传播特征研判 3–6 条，每条一句话（不超过 100 字）；",
    "risks：{\"high\":\"高风险（不超过 200 字）\",\"medium\":\"中风险\",\"general\":\"一般风险\"}；",
    "suggestions：下月工作建议 5–8 条，每条 {\"heading\":\"1.……。\",\"body\":\"具体措施（不超过 150 字）\"}。",
    '格式：{"overview":[""],"regionHotspots":[{"region":"","points":[""]}],"categories":[{"heading":"","body":""}],"features":[""],"risks":{"high":"","medium":"","general":""},"suggestions":[{"heading":"","body":""}]}',
  ].join("\n"),
  special: [
    "输出字段：",
    "hot：一句话概括舆情热点与风险集中点（不超过 120 字），接在导语后面；",
    "overall：总体态势一句话（不超过 60 字）；",
    "positive：正面舆情分析 3–4 条，每条 {\"heading\":\"人物故事感染力强\",\"body\":\"不超过 120 字\"}；",
    "negative：负向与风险舆情分析 2–4 条，格式同上；没有负面时说明本周期无重大负面舆情；",
    "judgment：总体判断一段（不超过 150 字）；shortcomings：短板一段（不超过 120 字）；",
    "suggestions：工作建议 4–5 条，每条 {\"heading\":\"强化移动阵地内容供给\",\"body\":\"不超过 150 字\"}。",
    '格式：{"hot":"","overall":"","positive":[{"heading":"","body":""}],"negative":[{"heading":"","body":""}],"judgment":"","shortcomings":"","suggestions":[{"heading":"","body":""}]}',
  ].join("\n"),
};

const rowForAi = (r: ReportRow, index: number) => ({
  index,
  标题: r.title.slice(0, 100),
  概要: r.summary.slice(0, 160),
  地市: r.region ?? "未注明",
  平台: PLATFORM_LABEL[r.platform],
  来源: r.source,
  等级: r.level ? OPINION_LEVEL_TEXT[r.level] : "",
  发布时间: r.publishedAt.slice(0, 10),
});

type AiOut = Record<string, unknown>;

async function callAi(kind: ReportKind, payload: unknown, s: AiSettings): Promise<{ data: AiOut; model: string }> {
  const system = `${SYSTEM_BASE}\n\n${SCHEMA[kind]}`;
  const user = JSON.stringify(payload);
  try {
    const r = aiCaller ? await aiCaller({ system, user }, s) : await chatCompletion(s, { system, user }, { maxTokens: 4000, signal: AbortSignal.timeout(Math.max(s.timeoutSec, 120) * 1000) });
    recordAiUsage({ purpose: "brief", model: s.model, usage: r.usage ?? null, ok: true });
    const text = r.content.trim();
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch {
      const obj = /\{[\s\S]*\}/.exec(text)?.[0];
      if (!obj) throw new Error("AI 没有返回 JSON");
      data = JSON.parse(obj);
    }
    if (!data || typeof data !== "object") throw new Error("AI 返回格式不对");
    return { data: data as AiOut, model: r.model };
  } catch (err) {
    if (!aiCaller) recordAiUsage({ purpose: "brief", model: s.model, usage: usageOfError(err), ok: false });
    throw err;
  }
}

const str = (v: unknown, max: number) => (typeof v === "string" ? v.replace(/\s+\n/g, "\n").trim().slice(0, max) : "");
const strList = (v: unknown, max: number, n: number) => (Array.isArray(v) ? v.map((x) => str(x, max)).filter(Boolean).slice(0, n) : []);
const sections = (v: unknown, n: number): ReportSection[] =>
  (Array.isArray(v) ? v : []).flatMap((x) => {
    if (!x || typeof x !== "object") return [];
    const o = x as Record<string, unknown>;
    const heading = str(o.heading, 80);
    const body = str(o.body, 400);
    return heading || body ? [{ heading, body }] : [];
  }).slice(0, n);

function analysisFrom(v: unknown, rows: ReportRow[], n: number): ReportSection[] {
  const used = new Set<number>();
  const out: ReportSection[] = [];
  for (const x of Array.isArray(v) ? v : []) {
    if (!x || typeof x !== "object") continue;
    const o = x as Record<string, unknown>;
    const ref = Number(o.ref);
    if (!Number.isInteger(ref) || ref < 0 || ref >= rows.length || used.has(ref)) continue;
    used.add(ref);
    const heading = str(o.heading, 80);
    const body = str(o.body, 400);
    if (heading && body) out.push({ heading, body });
    if (out.length >= n) break;
  }
  return out;
}

/* ------------------------------------------------------------------ *
 * 组装
 * ------------------------------------------------------------------ */

export type ComposeInput = { kind: ReportKind; params: ReportParams; issueNo: number; issueDay?: string };

export async function composeReport(input: ComposeInput): Promise<{ content: ReportContent; model: string | null }> {
  const { kind, params } = input;
  const settings = getTibetSettings();
  const r = settings.report;
  const topN = Math.min(Math.max(params.topN ?? (kind === "monthly" ? 15 : 10), 3), 50);
  const scope: Scope = {
    start: dayStartIso(params.startDay),
    end: dayEndIso(params.endDay),
    projectIds: params.projectIds,
    ...(kind === "special" ? { media: params.media ?? DEFAULT_SPECIAL_MEDIA, platforms: params.platforms ?? null, heavyOnly: params.heavyOnly === true } : {}),
  };
  const counts = countsIn(scope);
  const prevRange = previousRange(kind, params.startDay, params.endDay);
  const previous = prevRange ? countsIn({ ...scope, start: dayStartIso(prevRange.startDay), end: dayEndIso(prevRange.endDay) }) : null;
  const platforms = platformStats(scope);
  const topChannels = channelStats(scope, 10);
  const regions = regionStats(scope);
  const media = kind === "special" ? mediaStats(scope) : [];
  const months = kind === "special" ? monthStats(scope) : [];
  const negAll = sortNegatives(dedupeTitles(rowsIn(scope, { label: "negative", limit: kind === "monthly" ? 800 : 300 })));
  const negatives = negAll.slice(0, topN);
  const positives = dedupeTitles(sortByReach(rowsIn(scope, { label: "positive", limit: 200 }))).slice(0, kind === "special" ? topN : Math.min(topN, 5));
  const notices = kind === "weekly" ? noticeRows(scope, 5) : [];
  const rows = kind === "special" ? rowsIn(scope, { order: "time", limit: 5000 }) : [];
  let topic: ReportContent["topic"] = null;
  if ((kind === "daily" || kind === "weekly") && r.topicName && r.topicWords.length) {
    const t = topicScope(r.topicWords);
    const tc = topicCounts(scope, r.topicWords);
    const tneg = sortNegatives(rowsIn(scope, { label: "negative", where: t.where, params: t.params, limit: 20 })).slice(0, 5);
    const tone = tc.negative > tc.positive ? "中性偏负面" : tc.positive > 0 ? "中性偏正面" : "中性";
    topic = {
      name: r.topicName,
      total: tc.total,
      negative: tc.negative,
      positive: tc.positive,
      rows: tneg,
      text: `本监测周期内共抓取到涉及“${r.topicName}”相关词条信息${tc.total}条，整体${tone}，${tc.negative ? `负面舆情信息${tc.negative}条。` : "无负面舆情信息。"}`,
    };
  }
  const range = rangeTextOf(kind, params.startDay, params.endDay);
  const lead = leadOf(kind, params, r.dept, range, counts, previous, platforms, negAll);
  const overview: string[] = [];
  if (kind !== "special") {
    const tc = topChannelsText(topChannels, kind);
    if (tc) overview.push(tc);
  } else {
    const mediaText = media.slice(0, 4).map((m) => `${m.label}（${m.count}条）`).join("、");
    const platformText = platforms.slice(0, 3).map((p) => `${p.key === "news" ? "媒体官网" : p.label}（${p.count}条，占比${pct(p.count, counts.total)}）`).join("、");
    const peak = [...months].sort((a, b) => b.count - a.count).slice(0, 2);
    const peakShare = peak.reduce((n, m) => n + m.count, 0);
    if (mediaText) overview.push(`从信息来源看，${mediaText}信息量居前。`);
    if (platformText) overview.push(`从传播渠道看，${platformText}为主要发布平台。`);
    if (peak.length && months.length > 1) overview.push(`从时间分布看，${peak.map((m) => `${m.label}（${m.count}条）`).join("、")}为传播高峰，合计占比${pct(peakShare, counts.total)}。`);
  }
  const quietRegions = regionsWithoutNegatives(regions);
  const base: ReportContent = {
    kind,
    params,
    org: r.org,
    dept: r.dept,
    recipients: r.recipients,
    issueNo: input.issueNo,
    issueDay: input.issueDay ?? beijingDay(new Date()),
    rangeText: range,
    counts,
    previous,
    topChannels,
    platforms,
    regions,
    media,
    months,
    negatives,
    positives,
    quietRegions,
    notices,
    topic,
    rows,
    lead,
    overview,
    analysis: ruleAnalysis(negatives),
    regionHotspots: [],
    features: [],
    risks: [],
    suggestions: ruleSuggestions(negatives),
    writer: "rule",
    aiError: null,
  };
  // 规则兜底的各节
  if (kind === "daily") base.risks = ruleDailyRisks(negatives, counts);
  if (kind === "weekly") {
    const hotRegions = regions.filter((x) => x.key !== "全域" && x.negative).sort((a, b) => b.negative - a.negative).slice(0, 3).map((x) => x.label);
    base.risks = [
      {
        heading: "（一）整体舆情态势",
        body: `监测周期内，西藏文旅舆情总量${previous ? changeText(counts.total, previous.total, "上周") : "运行平稳"}，整体舆情基调${toneText(counts)}。${
          counts.negative ? `负面舆情${counts.negative}条${hotRegions.length ? `，主要涉及${hotRegions.join("、")}` : ""}，以游客个体体验、消费服务类内容为主。` : "本周期未监测到负面舆情。"
        }`,
      },
    ];
  }
  if (kind === "monthly") {
    base.regionHotspots = REGIONS.flatMap((reg: Region) => {
      const list = negAll.filter((x) => x.regions.includes(reg) || x.region === reg).slice(0, 5);
      return list.length ? [{ region: reg, points: list.map((x) => `${shortTitle(x.title)}：${x.summary || x.title}`) }] : [];
    });
    const negPlatforms = [...new Set(negAll.map((x) => PLATFORM_LABEL[x.platform]))].slice(0, 5);
    base.features = [
      ...(negPlatforms.length ? [`${negPlatforms.join("、")}是负面舆情首发与扩散的主要渠道。`] : []),
      ...(topChannels.length ? [`高频报道渠道依次为${topChannels.slice(0, 5).map((t) => t.label).join("、")}。`] : []),
    ];
    base.risks = [
      { heading: "1.高风险", body: negAll.filter((x) => x.level === "l1" || x.level === "l2").slice(0, 5).map((x) => shortTitle(x.title)).join("；") || "本月未出现Ⅰ、Ⅱ级负面舆情。" },
      { heading: "2.中风险", body: negAll.filter((x) => x.level === "l3").slice(0, 5).map((x) => shortTitle(x.title)).join("；") || "无。" },
      { heading: "3.一般风险", body: negAll.filter((x) => x.level === "l4").slice(0, 5).map((x) => shortTitle(x.title)).join("；") || "零散游客服务诉求类信息。" },
    ];
  }
  if (kind === "special") {
    base.analysis = [
      ...positives.slice(0, 3).map((x) => ({ heading: "正面舆情", body: `${shortTitle(x.title)}：${x.summary || x.title}` })),
      ...(negatives.length ? negatives.slice(0, 3).map((x) => ({ heading: "负向与风险舆情", body: `${shortTitle(x.title)}：${x.summary || x.title}` })) : [{ heading: "负向与风险舆情", body: "本周期无重大负面舆情。" }]),
    ];
    base.risks = [
      {
        heading: "3.1总体判断",
        body: `本周期“${params.subject || "官方媒体发布西藏文旅"}”相关舆情${
          counts.pending > counts.positive + counts.neutral + counts.negative
            ? "多数尚待 AI 研判，研判完成后重新生成报告可得到情感结论"
            : counts.negative / Math.max(counts.total, 1) >= 0.05
              ? "总体可控，但负面信息需持续关注"
              : counts.positive > counts.neutral
                ? "平稳向好，正面声量占主导"
                : "总体平稳，以中性信息为主"
        }。`,
      },
      { heading: "3.2短板", body: "景区开放、道路管制等权威信息发布渠道分散；短视频平台内容良莠不齐，需加强引导。" },
    ];
  }

  const s = getAiSettings();
  if (!aiCaller && !aiReady(s)) return { content: { ...base, aiError: s.enabled ? "AI 未配置（系统设置 → AI 模型），分析研判按规则生成" : "AI 研判已关闭，分析研判按规则生成" }, model: null };
  if (!counts.total) return { content: base, model: null };

  const payload = {
    报告类型: { daily: "日报", weekly: "周报", monthly: "月报", special: "专报" }[kind],
    统计区间: range,
    ...(kind === "special" ? { 专报主题: params.subject || "官方媒体发布西藏文旅", 发布媒体统计: media.slice(0, 10).map((m) => ({ 媒体: m.label, 条数: m.count, 负面: m.negative })) } : {}),
    总量: counts,
    上期总量: previous,
    平台分布: platforms.slice(0, 8).map((p) => ({ 平台: p.label, 条数: p.count, 负面: p.negative })),
    地市分布: regions.map((x) => ({ 地市: x.label, 条数: x.count, 负面: x.negative })),
    negatives: (kind === "monthly" ? negAll.slice(0, 40) : negatives).map(rowForAi),
    positives: positives.map(rowForAi),
    ...(topic ? { topic: { 名称: topic.name, 条数: topic.total, 负面: topic.negative, 负面条目: topic.rows.map((x) => x.title.slice(0, 60)) } } : {}),
  };
  try {
    const { data, model } = await callAi(kind, payload, s);
    const out: ReportContent = { ...base, writer: "ai" };
    if (kind === "daily" || kind === "weekly") {
      const ana = analysisFrom(data.analysis, negatives, kind === "daily" ? 6 : 8);
      if (ana.length || !negatives.length) out.analysis = ana;
      if (topic && str(data.topic, 80)) topic.text = `${topic.text.replace(/。$/, "")}，${str(data.topic, 80).replace(/^[，,]/, "").replace(/。?$/, "。")}`;
    }
    if (kind === "daily") {
      const short = strList(data.shortRisks, 120, 8);
      out.risks = [
        { heading: "（一）短期风险", body: short.length ? short.join("\n") : base.risks[0]!.body },
        { heading: "（二）中长期风险", body: str(data.longRisk, 400) || base.risks[1]!.body },
        { heading: "（三）舆情走势总体判断", body: str(data.overall, 800) || base.risks[2]!.body },
      ];
    }
    if (kind === "weekly") {
      const situation = strList(data.situation, 400, 4);
      out.risks = [{ heading: "（一）整体舆情态势", body: situation.length ? situation.join("\n") : base.risks[0]!.body }];
      const sug = sections(data.suggestions, 6);
      if (sug.length) out.suggestions = sug;
    }
    if (kind === "monthly") {
      const ov = strList(data.overview, 600, 3);
      if (ov.length) out.overview = ov;
      const hot = (Array.isArray(data.regionHotspots) ? data.regionHotspots : []).flatMap((x) => {
        if (!x || typeof x !== "object") return [];
        const o = x as Record<string, unknown>;
        const region = REGIONS.find((reg) => String(o.region ?? "").startsWith(reg));
        const points = strList(o.points, 300, 5);
        return region && points.length ? [{ region, points }] : [];
      });
      if (hot.length) out.regionHotspots = REGIONS.flatMap((reg) => hot.filter((h) => h.region === reg).slice(0, 1));
      const cats = sections(data.categories, 8);
      if (cats.length) out.analysis = cats;
      const feats = strList(data.features, 300, 8);
      const risks = (data.risks && typeof data.risks === "object" ? data.risks : {}) as Record<string, unknown>;
      out.risks = [
        { heading: "1.高风险", body: str(risks.high, 600) || base.risks[0]!.body },
        { heading: "2.中风险", body: str(risks.medium, 600) || base.risks[1]!.body },
        { heading: "3.一般风险", body: str(risks.general, 600) || base.risks[2]!.body },
      ];
      if (feats.length) out.features = feats.map((f) => f.replace(/^\d+[.、]\s*/, ""));
      const sug = sections(data.suggestions, 8);
      if (sug.length) out.suggestions = sug;
    }
    if (kind === "special") {
      const hot = str(data.hot, 300);
      if (hot) out.lead = `${base.lead}${hot.replace(/^[，,]/, "")}`;
      const overall = str(data.overall, 200);
      if (overall) out.overview = [overall, ...base.overview];
      const pos = sections(data.positive, 5).map((x) => ({ heading: `正面舆情：${x.heading}`, body: x.body }));
      const neg = sections(data.negative, 5).map((x) => ({ heading: `负向与风险舆情：${x.heading}`, body: x.body }));
      if (pos.length || neg.length) out.analysis = [...pos, ...neg];
      out.risks = [
        { heading: "3.1总体判断", body: str(data.judgment, 500) || base.risks[0]!.body },
        { heading: "3.2短板", body: str(data.shortcomings, 400) || base.risks[1]!.body },
      ];
      const sug = sections(data.suggestions, 6);
      if (sug.length) out.suggestions = sug;
    }
    return { content: out, model };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`[report] AI 撰写失败，改用规则生成：${msg}`);
    return { content: { ...base, aiError: `AI 撰写失败（${msg.slice(0, 120)}），分析研判按规则生成` }, model: null };
  }
}

