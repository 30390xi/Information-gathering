/**
 * 简报内容 = 统计（SQL 算好的数字）+ 研判（大模型写总体态势、归纳核心负面事件、概括槽点、给应对建议）。
 *
 * 负面事件先在本地归并：同一篇报道的转载（同项目、同标题指纹）算一组，按风险、转载量、互动量排序，
 * 取前 12 组交给模型合并成最多 3 个事件——模型只能引用这些候选的编号，原文链接由系统附上，避免编造。
 * 没配 AI 或调用失败时，事件取排名最前的 3 组，建议按槽点类别套用规则，简报照样能出。
 */
import { all, parseJson, type Param } from "../db.ts";
import { aiReady, getAiSettings, type AiSettings } from "../settings.ts";
import { chatCompletion, usageOfError } from "../ai/client.ts";
import { recordAiUsage, type TokenUsage } from "../ai/usage.ts";
import { LABEL_SQL, dailyBuckets, listProjects, type ProjectRow } from "../collect/projects.ts";
import {
  PLATFORM_LABEL,
  RISK_LABEL,
  isPlatform,
  type BriefComplaint,
  type BriefContent,
  type BriefCounts,
  type BriefEvent,
  type BriefPeriod,
  type BriefProjectRow,
  type BriefRef,
  type BriefScope,
  type Metrics,
  type Platform,
  type Risk,
} from "../../shared/types.ts";
import { beijingDateTime, compareText, rangeText, type BriefWindow } from "./period.ts";

export type BriefAiCaller = (prompts: { system: string; user: string }, s: AiSettings) => Promise<{ content: string; model: string; usage?: TokenUsage | null }>;
let aiCaller: BriefAiCaller | null = null;
/** 测试用：替换真实的模型调用 */
export function setBriefAiForTest(fn: BriefAiCaller | null): void {
  aiCaller = fn;
}

const CANDIDATES = 12;
const REFS_PER_EVENT = 5;

/* ------------------------------------------------------------------ *
 * 计数
 * ------------------------------------------------------------------ */

type Acc = BriefCounts & { scoreSum: number; scored: number };

const emptyAcc = (): Acc => ({ total: 0, positive: 0, neutral: 0, negative: 0, pending: 0, highRisk: 0, mediumRisk: 0, avgScore: null, scoreSum: 0, scored: 0 });

function finish(a: Acc): BriefCounts {
  const { scoreSum, scored, ...rest } = a;
  return { ...rest, avgScore: scored ? Math.round((scoreSum / scored) * 100) / 100 : null };
}

function addAcc(into: Acc, a: Acc): void {
  into.total += a.total;
  into.positive += a.positive;
  into.neutral += a.neutral;
  into.negative += a.negative;
  into.pending += a.pending;
  into.highRisk += a.highRisk;
  into.mediumRisk += a.mediumRisk;
  into.scoreSum += a.scoreSum;
  into.scored += a.scored;
}

function scopeSql(projectId: number | null): { sql: string; params: Param[] } {
  return projectId ? { sql: "AND m.project_id = ?", params: [projectId] } : { sql: "", params: [] };
}

/** 区间内（按发布时间）每个项目的声量、情感、风险 */
function countByProject(start: string, end: string, projectId: number | null): Map<number, Acc> {
  const s = scopeSql(projectId);
  const rows = all<{ pid: number; total: number; positive: number; neutral: number; negative: number; pending: number; high: number; medium: number; score_sum: number | null; scored: number }>(
    `SELECT x.project_id AS pid,
            SUM(x.label != 'irrelevant') AS total,
            SUM(x.label = 'positive') AS positive,
            SUM(x.label = 'neutral') AS neutral,
            SUM(x.label = 'negative') AS negative,
            SUM(x.label = 'pending') AS pending,
            SUM(x.label != 'irrelevant' AND x.risk = 'high') AS high,
            SUM(x.label != 'irrelevant' AND x.risk = 'medium') AS medium,
            SUM(CASE WHEN x.label IN ('positive', 'neutral', 'negative') THEN x.score END) AS score_sum,
            SUM(x.label IN ('positive', 'neutral', 'negative')) AS scored
       FROM (SELECT m.project_id, m.risk, COALESCE(m.manual_sentiment, m.sentiment) AS score, ${LABEL_SQL} AS label
               FROM mentions m
              WHERE m.deleted_at IS NULL AND m.published_at >= ? AND m.published_at < ? ${s.sql}) x
      GROUP BY x.project_id`,
    start,
    end,
    ...s.params,
  );
  return new Map(
    rows.map((r) => [
      r.pid,
      {
        total: r.total,
        positive: r.positive,
        neutral: r.neutral,
        negative: r.negative,
        pending: r.pending,
        highRisk: r.high,
        mediumRisk: r.medium,
        avgScore: null,
        scoreSum: r.score_sum ?? 0,
        scored: r.scored,
      },
    ]),
  );
}

function platformsIn(w: BriefWindow, projectId: number | null): BriefContent["platforms"] {
  const s = scopeSql(projectId);
  return all<{ platform: string; count: number; negative: number }>(
    `SELECT x.platform, COUNT(*) AS count, SUM(x.label = 'negative') AS negative
       FROM (SELECT m.platform, ${LABEL_SQL} AS label FROM mentions m
              WHERE m.deleted_at IS NULL AND m.published_at >= ? AND m.published_at < ? ${s.sql}) x
      WHERE x.label != 'irrelevant' GROUP BY x.platform ORDER BY count DESC`,
    w.start,
    w.end,
    ...s.params,
  ).map((r) => ({ platform: (isPlatform(r.platform) ? r.platform : "other") as Platform, count: r.count, negative: r.negative }));
}

function negativeByCategory(start: string, end: string, projectId: number | null): Map<string, number> {
  const s = scopeSql(projectId);
  return new Map(
    all<{ category: string; n: number }>(
      `SELECT COALESCE(x.category, '未分类') AS category, COUNT(*) AS n
         FROM (SELECT m.category, ${LABEL_SQL} AS label FROM mentions m
                WHERE m.deleted_at IS NULL AND m.published_at >= ? AND m.published_at < ? ${s.sql}) x
        WHERE x.label = 'negative' GROUP BY 1 ORDER BY n DESC`,
      start,
      end,
      ...s.params,
    ).map((r) => [r.category, r.n]),
  );
}

/* ------------------------------------------------------------------ *
 * 负面内容归并：同一篇报道的转载算一组
 * ------------------------------------------------------------------ */

type NegRow = {
  id: number;
  project_id: number;
  project_name: string;
  title: string;
  url: string;
  site_name: string | null;
  source_name: string | null;
  source_id: string;
  platform: string;
  published_at: string;
  ai_summary: string | null;
  item_summary: string;
  risk: string | null;
  score: number | null;
  category: string | null;
  title_fp: string;
  metrics: string;
};

export type NegGroup = {
  key: string;
  projectId: number;
  projectName: string;
  title: string;
  summary: string;
  category: string | null;
  risk: Risk;
  minScore: number | null;
  count: number;
  engagement: number;
  latest: string;
  refs: BriefRef[];
  rank: number;
};

const RISK_WEIGHT: Record<Risk, number> = { high: 3, medium: 2, low: 1, none: 0 };

function engagementOf(m: Metrics): number {
  return (m.likes ?? 0) + (m.comments ?? 0) * 2 + (m.shares ?? 0) * 3 + (m.collects ?? 0) + Math.round((m.views ?? 0) / 100);
}

function toRef(r: NegRow): BriefRef {
  return {
    mentionId: r.id,
    projectId: r.project_id,
    projectName: r.project_name,
    title: r.title,
    url: r.url,
    source: r.site_name || r.source_name || r.source_id,
    platform: (isPlatform(r.platform) ? r.platform : "other") as Platform,
    publishedAt: r.published_at,
  };
}

function asRisk(v: string | null): Risk {
  return v === "high" || v === "medium" || v === "low" ? v : "none";
}

export function negativeGroups(w: BriefWindow, projectId: number | null): NegGroup[] {
  const s = scopeSql(projectId);
  const rows = all<NegRow>(
    `SELECT m.id, m.project_id, p.name AS project_name, i.title, i.url, i.site_name, src.name AS source_name, i.source_id, i.platform,
            m.published_at, m.ai_summary, i.summary AS item_summary, m.risk, COALESCE(m.manual_sentiment, m.sentiment) AS score, m.category,
            i.title_fp, i.metrics
       FROM mentions m
       JOIN items i ON i.id = m.item_id
       JOIN projects p ON p.id = m.project_id
       LEFT JOIN sources src ON src.id = i.source_id
      WHERE m.deleted_at IS NULL AND m.published_at >= ? AND m.published_at < ? AND (${LABEL_SQL}) = 'negative' ${s.sql}
      ORDER BY m.published_at DESC, m.id DESC
      LIMIT 600`,
    w.start,
    w.end,
    ...s.params,
  );
  const groups = new Map<string, NegRow[]>();
  for (const r of rows) {
    const key = r.title_fp ? `${r.project_id}|${r.title_fp}` : `m${r.id}`;
    groups.set(key, [...(groups.get(key) ?? []), r]);
  }
  const out: NegGroup[] = [];
  for (const [key, list] of groups) {
    // 代表条目：风险最高的里面最早发布的（通常是首发）
    const sorted = [...list].sort((a, b) => RISK_WEIGHT[asRisk(b.risk)] - RISK_WEIGHT[asRisk(a.risk)] || a.published_at.localeCompare(b.published_at));
    const head = sorted[0]!;
    const risk = asRisk(head.risk);
    const scores = list.map((r) => r.score).filter((v): v is number => typeof v === "number");
    const minScore = scores.length ? Math.min(...scores) : null;
    const engagement = list.reduce((n, r) => n + engagementOf(parseJson<Metrics>(r.metrics, {})), 0);
    const cats = new Map<string, number>();
    for (const r of list) if (r.category) cats.set(r.category, (cats.get(r.category) ?? 0) + 1);
    const category = [...cats].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
    out.push({
      key,
      projectId: head.project_id,
      projectName: head.project_name,
      title: head.title,
      summary: (head.ai_summary || head.item_summary || "").slice(0, 160),
      category,
      risk,
      minScore,
      count: list.length,
      engagement,
      latest: list.reduce((t, r) => (r.published_at > t ? r.published_at : t), ""),
      refs: sorted.slice(0, REFS_PER_EVENT).map(toRef),
      rank: RISK_WEIGHT[risk] * 1000 + Math.min(list.length, 30) * 20 + Math.log10(1 + engagement) * 30 + (minScore === 1 ? 50 : 0),
    });
  }
  return out.sort((a, b) => b.rank - a.rank || b.latest.localeCompare(a.latest));
}

/* ------------------------------------------------------------------ *
 * 规则：没有 AI 时的事件、建议与一句话态势
 * ------------------------------------------------------------------ */

const CATEGORY_ADVICE: Record<string, string> = {
  排队拥堵: "高峰时段增派人手、增开观光车或接驳车，通过官方渠道发布实时客流和分时预约提示。",
  票务价格: "核查票价公示和退改规则是否清晰，畅通退票与投诉渠道，及时回应价格质疑。",
  服务质量: "针对被投诉的服务环节复盘并开展培训，公布投诉电话并限时回复游客。",
  卫生环境: "加密保洁巡查频次，优先处理厕所、垃圾点等被反映的区域。",
  安全事故: "立即核实安全隐患与人员情况，通过官方渠道公开处置进展，做好善后和媒体沟通。",
  交通出行: "优化停车与接驳安排，提前发布交通管制和出行提示。",
  设施设备: "排查被反映的设施故障并尽快维修，在现场设置提示和替代方案。",
  管理秩序: "加强现场秩序管理和引导，整治黄牛、拉客、强制消费等问题。",
  虚假宣传: "核对宣传内容与实际是否一致，及时更正容易引起误解的表述。",
  游客体验: "梳理游客体验类反馈，针对性改进游览动线、标识和信息提示。",
};
const GENERIC_ADVICE = "对差评逐条核实并回应，问题较集中的环节安排专人跟进整改。";

function changeWord(cur: number, prev: number): string {
  if (!prev) return cur ? "（上期为 0）" : "";
  const p = Math.round(((cur - prev) / prev) * 100);
  return p === 0 ? "，与上期持平" : p > 0 ? `，较上期上升 ${p}%` : `，较上期下降 ${-p}%`;
}

export function ruleHeadline(cur: BriefCounts, prev: BriefCounts, cmp: string): string {
  if (!cur.total) return "本期没有采集到与项目相关的舆情。";
  const parts = [`声量 ${cur.total} 条${changeWord(cur.total, prev.total).replace("上期", cmp)}`];
  parts.push(cur.negative ? `差评 ${cur.negative} 条` : "没有差评");
  if (cur.highRisk) parts.push(`高风险 ${cur.highRisk} 条，需尽快处置`);
  return `${parts.join("；")}。`;
}

/** 事件标题：去掉「_四川在线」「 - 网易新闻」这类站名后缀，太长的截断 */
export function eventTitle(title: string): string {
  const t = title.replace(/\s*[_|｜\-—–]\s*[^_|｜\-—–]{2,16}$/u, "").trim() || title;
  return t.length > 30 ? `${t.slice(0, 30)}…` : t;
}

function levelOf(r: Risk): BriefEvent["level"] {
  return r === "high" ? "high" : r === "medium" ? "medium" : "low";
}

function ruleEvents(groups: NegGroup[], scope: BriefScope): BriefEvent[] {
  return groups.slice(0, 3).map((g) => ({
    title: eventTitle(g.title),
    projectName: scope === "all" ? g.projectName : null,
    summary: g.summary,
    level: levelOf(g.risk),
    // 按问题类别给建议；类别不明的高风险事件按安全事件处置
    suggestion: (g.category && CATEGORY_ADVICE[g.category]) || (g.risk === "high" ? CATEGORY_ADVICE["安全事故"]! : GENERIC_ADVICE),
    count: g.count,
    refs: g.refs,
  }));
}

function ruleSuggestions(events: BriefEvent[], complaints: BriefComplaint[], cur: BriefCounts): string[] {
  const out: string[] = [];
  const high = events.find((e) => e.level === "high");
  if (high) out.push(`对高风险事件「${high.title}」尽快核实情况，必要时通过官方渠道发布说明，并持续跟踪传播。`);
  for (const c of complaints) {
    const advice = CATEGORY_ADVICE[c.category];
    if (advice && !out.includes(advice)) out.push(advice);
    if (out.length >= 4) break;
  }
  if (cur.negative && out.length < 2) out.push(GENERIC_ADVICE);
  if (!cur.negative && cur.total) out.push("本期口碑平稳，建议持续发布优质内容、及时回应游客评价，巩固正面口碑。");
  return out.slice(0, 5);
}

/* ------------------------------------------------------------------ *
 * 大模型撰写
 * ------------------------------------------------------------------ */

const SYSTEM_PROMPT = [
  "你是文旅舆情分析师，为景区管理层撰写舆情简报。用户会给出系统统计好的数据（JSON）。请据此写出简报要点，只输出 JSON。",
  "要求：只依据给出的数据，不要编造数据里没有的事实、数字或原因；语言简练、客观，面向管理者。",
  "",
  "【输出字段】",
  "1. headline：一句话总体态势，不超过 50 字，点出声量变化和最需要关注的问题。",
  "2. overview：总体研判，2–3 句，不超过 150 字。",
  "3. events：从 negatives（候选负面内容，按严重程度排过序）中归纳最多 3 个核心负面事件，按严重程度排序；说的是同一件事的候选要合并。每个事件：",
  "   title 事件名称（不超过 20 字）；project 所属项目名称；refs 涉及的候选 index 数组（只能用 negatives 里出现的 index）；",
  "   summary 事件经过与影响（不超过 80 字）；level 严重程度 high / medium / low；suggestion 处置建议（不超过 50 字）。",
  "   negatives 为空时输出空数组。",
  "4. complaints：对 categories 里的每个类别，用一句话概括游客具体在抱怨什么（不超过 40 字），格式 {\"category\":\"排队拥堵\",\"points\":\"……\"}。",
  "5. suggestions：3–5 条应对建议，每条不超过 60 字，具体、可执行，优先针对核心负面事件和高频槽点；没有负面时给出维护口碑、加强正面传播的建议。",
  "",
  '输出格式：{"headline":"","overview":"","events":[{"title":"","project":"","refs":[0],"summary":"","level":"high","suggestion":""}],"complaints":[{"category":"","points":""}],"suggestions":[""]}',
].join("\n");

function countsForAi(c: BriefCounts) {
  return { 声量: c.total, 好评: c.positive, 中评: c.neutral, 差评: c.negative, 待研判: c.pending, 高风险: c.highRisk, 中风险: c.mediumRisk, 平均分: c.avgScore };
}

export function buildBriefPayload(input: {
  scopeName: string;
  project: Pick<ProjectRow, "name" | "description" | "keywords"> | null;
  period: BriefPeriod;
  w: BriefWindow;
  cur: BriefCounts;
  prev: BriefCounts;
  projects: BriefProjectRow[];
  groups: NegGroup[];
  complaints: { category: string; count: number; previous: number; samples: string[] }[];
}): string {
  return JSON.stringify({
    范围: input.scopeName,
    ...(input.project ? { 项目说明: input.project.description || "（无）", 关键词: input.project.keywords.join("、") } : {}),
    简报类型: input.period === "weekly" ? "周报" : "日报",
    统计区间: rangeText(input.w),
    对比: compareText(input.period, input.w.partial),
    本期: countsForAi(input.cur),
    上期: countsForAi(input.prev),
    ...(input.projects.length
      ? { 各项目: input.projects.slice(0, 30).map((p) => ({ 项目: p.name, 声量: p.current.total, 上期声量: p.previous.total, 差评: p.current.negative, 上期差评: p.previous.negative, 高风险: p.current.highRisk })) }
      : {}),
    negatives: input.groups.slice(0, CANDIDATES).map((g, index) => ({
      index,
      项目: g.projectName,
      标题: g.title.slice(0, 80),
      摘要: g.summary.slice(0, 120),
      平台: PLATFORM_LABEL[g.refs[0]?.platform ?? "other"],
      来源: g.refs[0]?.source ?? "",
      发布时间: beijingDateTime(g.refs[0]?.publishedAt ?? g.latest),
      风险: RISK_LABEL[g.risk],
      情感分: g.minScore,
      相关条数: g.count,
      互动量: g.engagement,
    })),
    categories: input.complaints.slice(0, 10).map((c) => ({ category: c.category, 差评数: c.count, 上期: c.previous, 典型内容: c.samples.slice(0, 3) })),
  });
}

type AiBrief = {
  headline: string;
  overview: string;
  events: { title: string; project: string; refs: number[]; summary: string; level: BriefEvent["level"] | null; suggestion: string }[];
  complaints: Map<string, string>;
  suggestions: string[];
};

const str = (v: unknown, max: number): string => (typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, max) : "");

export function parseAiBrief(content: string, candidates: number): AiBrief {
  const text = content.trim();
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    const obj = /\{[\s\S]*\}/.exec(text)?.[0];
    if (!obj) throw new Error("AI 没有返回 JSON");
    data = JSON.parse(obj);
  }
  if (!data || typeof data !== "object") throw new Error("AI 返回格式不对");
  const o = data as Record<string, unknown>;
  const headline = str(o.headline, 120);
  if (!headline) throw new Error("AI 没有给出总体态势");
  const events = (Array.isArray(o.events) ? o.events : []).slice(0, 3).flatMap((raw) => {
    if (!raw || typeof raw !== "object") return [];
    const e = raw as Record<string, unknown>;
    const refs = [...new Set((Array.isArray(e.refs) ? e.refs : []).map(Number).filter((n) => Number.isInteger(n) && n >= 0 && n < candidates))];
    const title = str(e.title, 40);
    if (!title || !refs.length) return [];
    const level: BriefEvent["level"] | null = e.level === "high" || e.level === "medium" || e.level === "low" ? e.level : null;
    return [{ title, project: str(e.project, 40), refs, summary: str(e.summary, 200), level, suggestion: str(e.suggestion, 120) }];
  });
  const complaints = new Map<string, string>();
  for (const raw of Array.isArray(o.complaints) ? o.complaints : []) {
    if (!raw || typeof raw !== "object") continue;
    const c = raw as Record<string, unknown>;
    const category = str(c.category, 20);
    const points = str(c.points, 100);
    if (category && points) complaints.set(category, points);
  }
  const suggestions = (Array.isArray(o.suggestions) ? o.suggestions : []).map((s) => str(s, 150)).filter(Boolean).slice(0, 5);
  return { headline, overview: str(o.overview, 400), events, complaints, suggestions };
}

/** 调一次模型并记下用量（简报撰写） */
async function callAi(system: string, user: string, s: AiSettings): Promise<{ content: string; model: string }> {
  try {
    const r = aiCaller ? await aiCaller({ system, user }, s) : await chatCompletion(s, { system, user }, { maxTokens: 2000 });
    recordAiUsage({ purpose: "brief", model: s.model, usage: r.usage ?? null, ok: true });
    return { content: r.content, model: r.model };
  } catch (err) {
    recordAiUsage({ purpose: "brief", model: s.model, usage: usageOfError(err), ok: false });
    throw err;
  }
}

/* ------------------------------------------------------------------ *
 * 组装
 * ------------------------------------------------------------------ */

export type ComposeInput = { scope: BriefScope; project: ProjectRow | null; period: BriefPeriod; w: BriefWindow };

export async function composeBrief(input: ComposeInput): Promise<{ content: BriefContent; model: string | null }> {
  const { scope, project, period, w } = input;
  const projectId = scope === "project" ? project?.id ?? null : null;
  if (scope === "project" && !projectId) throw new Error("项目不存在");

  // 声量与情感：按项目统计，再合计
  const curBy = countByProject(w.start, w.end, projectId);
  const prevBy = countByProject(w.prevStart, w.prevEnd, projectId);
  const curAcc = emptyAcc();
  const prevAcc = emptyAcc();
  for (const a of curBy.values()) addAcc(curAcc, a);
  for (const a of prevBy.values()) addAcc(prevAcc, a);
  const cur = finish(curAcc);
  const prev = finish(prevAcc);

  let projects: BriefProjectRow[] = [];
  if (scope === "all") {
    projects = listProjects()
      .filter((p) => p.enabled || curBy.has(p.id) || prevBy.has(p.id))
      .map((p) => ({ projectId: p.id, name: p.name, current: finish(curBy.get(p.id) ?? emptyAcc()), previous: finish(prevBy.get(p.id) ?? emptyAcc()) }))
      .sort((a, b) => b.current.total - a.current.total || b.current.negative - a.current.negative || a.name.localeCompare(b.name, "zh-CN"));
  }

  const groups = negativeGroups(w, projectId);
  const curCats = negativeByCategory(w.start, w.end, projectId);
  const prevCats = negativeByCategory(w.prevStart, w.prevEnd, projectId);
  const complaintBase = [...curCats].map(([category, count]) => {
    const own = groups.filter((g) => (g.category ?? "未分类") === category);
    return {
      category,
      count,
      previous: prevCats.get(category) ?? 0,
      share: cur.negative ? count / cur.negative : 0,
      refs: own.slice(0, 3).map((g) => g.refs[0]!).filter(Boolean),
      samples: own.slice(0, 4).map((g) => g.summary || g.title),
    };
  });

  const cmp = compareText(period, w.partial);
  // 周报的每日分布：以区间最后一刻所在的那天为最后一天
  const daily = period === "weekly" ? dailyBuckets(projectId, 7, new Date(Date.parse(w.end) - 1)) : [];
  const base = { compareText: cmp, current: cur, previous: prev, daily, platforms: platformsIn(w, projectId), projects };

  const fallbackComplaints: BriefComplaint[] = complaintBase.map(({ samples, ...c }) => ({ ...c, points: samples[0] ?? "" }));
  const fallbackEvents = ruleEvents(groups, scope);
  const rule = (aiError: string | null): BriefContent => ({
    ...base,
    headline: ruleHeadline(cur, prev, cmp),
    overview: "",
    events: fallbackEvents,
    complaints: fallbackComplaints,
    suggestions: ruleSuggestions(fallbackEvents, fallbackComplaints, cur),
    writer: "rule",
    aiError,
  });

  const s = getAiSettings();
  if (!aiCaller && !aiReady(s)) return { content: rule(s.enabled ? "AI 未配置（系统设置 → AI 模型），事件归纳与建议按规则生成" : "AI 研判已关闭，事件归纳与建议按规则生成"), model: null };
  // 没有任何舆情时不必调用模型
  if (!cur.total) return { content: rule(null), model: null };

  const scopeName = scope === "project" ? project!.name : `全部 ${projects.length} 个项目`;
  const payload = buildBriefPayload({ scopeName, project: scope === "project" ? project : null, period, w, cur, prev, projects, groups, complaints: complaintBase });
  try {
    const { content, model } = await callAi(SYSTEM_PROMPT, payload, s);
    const ai = parseAiBrief(content, Math.min(groups.length, CANDIDATES));
    const events: BriefEvent[] = ai.events.map((e) => {
      const picked = e.refs.map((i) => groups[i]!).filter(Boolean);
      const worst = picked.reduce<Risk>((r, g) => (RISK_WEIGHT[g.risk] > RISK_WEIGHT[r] ? g.risk : r), "none");
      return {
        title: e.title,
        projectName: scope === "all" ? e.project || picked[0]?.projectName || null : null,
        summary: e.summary,
        level: e.level ?? levelOf(worst),
        suggestion: e.suggestion,
        count: picked.reduce((n, g) => n + g.count, 0),
        refs: picked.flatMap((g) => g.refs).slice(0, REFS_PER_EVENT),
      };
    });
    const complaints: BriefComplaint[] = complaintBase.map(({ samples, ...c }) => ({ ...c, points: ai.complaints.get(c.category) ?? samples[0] ?? "" }));
    return {
      content: {
        ...base,
        headline: ai.headline,
        overview: ai.overview,
        // 模型没归纳出事件但确实有负面内容时，用规则补上，避免简报里「核心负面事件」一栏空着
        events: events.length || !groups.length ? events : fallbackEvents,
        complaints,
        suggestions: ai.suggestions.length ? ai.suggestions : ruleSuggestions(events, complaints, cur),
        writer: "ai",
        aiError: null,
      },
      model,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`[brief] AI 撰写失败，改用规则生成：${msg}`);
    return { content: rule(`AI 撰写失败（${msg.slice(0, 120)}），事件归纳与建议按规则生成`), model: null };
  }
}
