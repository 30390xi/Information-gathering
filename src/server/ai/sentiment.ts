/**
 * AI 舆情研判：对每条命中判断「是否真的在说本项目」与「对本项目的情感倾向（1–5 分）」，
 * 同时给出类别、风险等级、发布主体和一句话摘要。
 *
 * 队列就是 mentions 表里 ai_status = 'pending' 的行：重启后接着做；失败按 1/5/15/60 分钟重试。
 * 新闻类内容会先等正文抓取（最多 20 分钟），拿到正文再判，准确得多。
 * 人工校正过的结论会作为示例带进提示词，越用越贴合口径。
 * 每次调用的 Token 用量记进 ai_usage（设置页的「AI 消耗与成本」）。
 */
import { all, get, nowIso, parseJson, run } from "../db.ts";
import { aiReady, aiUsedToday, getAiSettings, type AiSettings } from "../settings.ts";
import { chatCompletion, usageOfError } from "./client.ts";
import { recordAiUsage, type TokenUsage } from "./usage.ts";
import { getProject, type ProjectRow } from "../collect/projects.ts";
import { compileTerm, makeSnippet, type CompiledTerm } from "../lib/text.ts";
import {
  CATEGORIES,
  PLATFORM_LABEL,
  PUBLISHER_LABEL,
  RISK_LABEL,
  SENTIMENT_TEXT,
  isPlatform,
  sentimentLabel,
  type Publisher,
  type Risk,
  type ItemComment,
} from "../../shared/types.ts";

export type Verdict = {
  index: number;
  relevant: boolean;
  score: number;
  category: string;
  risk: Risk;
  publisher: Publisher;
  summary: string;
  reason: string;
};

export type AiCaller = (prompts: { system: string; user: string }, s: AiSettings) => Promise<{ content: string; model: string; usage?: TokenUsage | null }>;
let caller: AiCaller | null = null;
/** 测试用：替换真实的模型调用 */
export function setAiCallerForTest(fn: AiCaller | null): void {
  caller = fn;
}

const RETRY_MINUTES = [1, 5, 15, 60];
const CONTENT_WAIT_MS = 20 * 60_000;
const TEXT_LEN = 700;

/* ------------------------------------------------------------------ *
 * 提示词
 * ------------------------------------------------------------------ */

export function buildSystemPrompt(project: Pick<ProjectRow, "name" | "description" | "keywords">, examples: string[]): string {
  const lines = [
    "你是文旅项目（景区、度假区、文旅企业等）的舆情分析员。下面是监测项目的信息，以及系统按关键词采集到的若干条内容。请逐条研判，只输出 JSON。",
    "",
    "【监测项目】",
    `名称：${project.name}`,
    `说明：${project.description || "（无）"}`,
    `关键词：${project.keywords.join("、")}`,
    "",
    "【研判要求】",
    "1. relevant：内容是否确实在说这个项目。同名但指别的地方或事物、只是顺带罗列地名、与项目无关的广告引流，判 false。",
    "2. score：内容对「本项目」的情感倾向，1–5 的整数：",
    "   5 明显正面：赞扬、推荐、获得荣誉、正面报道",
    "   4 偏正面",
    "   3 中性：客观报道、通知公告、攻略信息、没有明显态度",
    "   2 偏负面：抱怨、不满、批评、负面体验",
    "   1 明显负面：投诉维权、安全事故、曝光、强烈批评、可能引发舆论发酵",
    "   评价对象是本项目，不是文章整体语气。例如「景区成功救援受困游客」对景区是正面的；relevant 为 false 时 score 给 3。",
    `3. category：从下列中选一个最贴切的：${CATEGORIES.join("、")}`,
    "4. risk：舆情风险，none / low / medium / high。负面且涉及安全事故、人员伤亡、违法违规、官方或主流媒体曝光、可能大范围传播的为 high；一般负面投诉为 medium；轻微吐槽为 low；非负面为 none。",
    "5. publisher：发布主体，official（景区或政府官方）/ media（新闻媒体）/ self_media（自媒体、博主）/ user（普通网友、游客）/ marketing（营销号、广告、旅行社引流）/ unknown。",
    "6. summary：不超过 50 字，概括这条内容与本项目相关的要点。",
    "7. reason：不超过 30 字，说明打分理由。",
    "",
    "有的视频、笔记附有热门评论（comments，按点赞从高到低）：这类内容的标题常常只是引子（例如「刚从 XX 回来，听我一句劝」），真正的态度和细节在评论里。判断相关性、情感和风险时要结合评论，多条高赞评论集中反映的问题按负面计。",
    "平台为「点评」的是游客在携程等平台上对本项目的点评，rating 是游客自己打的分（满分 5 分）：情感以点评内容为准、参考打分，1–2 分的通常是差评；publisher 一般是 user。",
    "平台为「投诉」的是消费者在黑猫投诉等平台上的投诉，正文开头写了投诉对象和诉求：投诉对象是本项目（或本项目的票务、索道、酒店等经营方）时，score 一般为 1–2，risk 至少 medium；只是顺带提到本项目的，按实际关系判断相关性。",
  ];
  if (examples.length) {
    lines.push("", "【人工校正过的例子】（遇到类似内容请参照这个口径）", ...examples.map((e) => `- ${e}`));
  }
  lines.push(
    "",
    '输出格式：{"results":[{"index":0,"relevant":true,"score":2,"category":"排队拥堵","risk":"medium","publisher":"user","summary":"……","reason":"……"}]}',
    "每条输入都要有一条对应结果，index 与输入一致，不要输出其它文字。",
  );
  return lines.join("\n");
}

type PendingRow = {
  id: number;
  project_id: number;
  ai_attempts: number;
  title: string;
  summary: string;
  content: string;
  author: string | null;
  site_name: string | null;
  platform: string;
  published_at: string;
  /** 热门评论（JSON） */
  comments?: string;
  /** 互动量（JSON），点评的游客打分在 rating 里 */
  metrics?: string;
};

const COMMENTS_LEN = 600;

/** 热门评论压成几行「评论内容（赞 1.2万）」，总长不超过 600 字 */
function commentLines(raw: string | undefined): string[] {
  if (!raw || raw === "[]") return [];
  let list: ItemComment[];
  try {
    list = JSON.parse(raw) as ItemComment[];
  } catch {
    return [];
  }
  const out: string[] = [];
  let total = 0;
  for (const c of list.slice(0, 10)) {
    const likes = c.likes ? `（赞 ${c.likes >= 10_000 ? `${(c.likes / 10_000).toFixed(1).replace(/\.0$/, "")}万` : c.likes}）` : "";
    const line = `${c.text.slice(0, 160)}${likes}`;
    if (total + line.length > COMMENTS_LEN && out.length) break;
    out.push(line);
    total += line.length;
  }
  return out;
}

function projectTerms(p: ProjectRow): CompiledTerm[] {
  return p.keywords.flatMap((k) => k.split(/[+＋]/)).map((t) => compileTerm(t)).filter((t): t is CompiledTerm => Boolean(t));
}

function beijingTime(iso: string): string {
  return new Date(Date.parse(iso) + 8 * 3_600_000).toISOString().slice(0, 16).replace("T", " ");
}

/** 点评的游客打分：「2/5」；没有打分返回 null */
function ratingText(metrics: string | undefined): string | null {
  if (!metrics || metrics === "{}") return null;
  const r = parseJson<{ rating?: unknown }>(metrics, {}).rating;
  return typeof r === "number" && r > 0 && r <= 5 ? `${r}/5` : null;
}

export function buildUserPayload(rows: PendingRow[], terms: CompiledTerm[]): string {
  return JSON.stringify(
    rows.map((r, index) => {
      // 长文只截取关键词附近的一段，评价对象更聚焦
      const source = r.content || r.summary || "";
      const text = r.content ? makeSnippet(source, terms, TEXT_LEN).text : source.slice(0, TEXT_LEN);
      const rating = ratingText(r.metrics);
      return {
        index,
        platform: isPlatform(r.platform) ? PLATFORM_LABEL[r.platform] : r.platform,
        source: [r.site_name, r.author].filter(Boolean).join(" · ") || "未知",
        published: beijingTime(r.published_at),
        title: r.title.slice(0, 160),
        text,
        ...(rating ? { rating } : {}),
        ...(commentLines(r.comments).length ? { comments: commentLines(r.comments) } : {}),
      };
    }),
  );
}

function examplesFor(projectId: number): string[] {
  return all<{ title: string; manual_sentiment: number | null; manual_relevant: number | null }>(
    `SELECT i.title, m.manual_sentiment, m.manual_relevant FROM mentions m JOIN items i ON i.id = m.item_id
      WHERE m.project_id = ? AND (m.manual_sentiment IS NOT NULL OR m.manual_relevant IS NOT NULL)
      ORDER BY m.updated_at DESC LIMIT 8`,
    projectId,
  ).map((r) => {
    const title = `「${r.title.slice(0, 50)}」`;
    if (r.manual_relevant === 0) return `${title} → 与本项目无关`;
    const label = sentimentLabel(r.manual_sentiment);
    return `${title} → ${r.manual_sentiment} 分（${label ? SENTIMENT_TEXT[label] : "中评"}）`;
  });
}

/* ------------------------------------------------------------------ *
 * 解析
 * ------------------------------------------------------------------ */

const RISKS = new Set(Object.keys(RISK_LABEL));
const PUBLISHERS = new Set(Object.keys(PUBLISHER_LABEL));
const CATEGORY_SET = new Set<string>(CATEGORIES);

function asBool(v: unknown): boolean | null {
  if (typeof v === "boolean") return v;
  if (v === "true" || v === 1 || v === "1") return true;
  if (v === "false" || v === 0 || v === "0") return false;
  return null;
}

export function parseVerdicts(content: string, expected: number[]): Map<number, Verdict> {
  const text = content.trim();
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    const obj = /\{[\s\S]*\}/.exec(text)?.[0];
    if (!obj) throw new Error("AI 没有返回 JSON");
    data = JSON.parse(obj);
  }
  const list = Array.isArray(data) ? data : (data as { results?: unknown }).results;
  if (!Array.isArray(list)) throw new Error("AI 返回里没有 results 数组");
  const allowed = new Set(expected);
  const out = new Map<number, Verdict>();
  for (const raw of list) {
    if (!raw || typeof raw !== "object") continue;
    const v = raw as Record<string, unknown>;
    const index = Number(v.index);
    if (!Number.isInteger(index) || !allowed.has(index) || out.has(index)) continue;
    const relevant = asBool(v.relevant);
    const score = Math.round(Number(v.score));
    if (relevant === null || !Number.isFinite(score)) continue;
    const category = typeof v.category === "string" && CATEGORY_SET.has(v.category.trim()) ? v.category.trim() : "其他";
    const risk = typeof v.risk === "string" && RISKS.has(v.risk.trim()) ? (v.risk.trim() as Risk) : "none";
    const publisher = typeof v.publisher === "string" && PUBLISHERS.has(v.publisher.trim()) ? (v.publisher.trim() as Publisher) : "unknown";
    out.set(index, {
      index,
      relevant,
      score: Math.min(5, Math.max(1, score)),
      category,
      risk,
      publisher,
      summary: typeof v.summary === "string" ? v.summary.trim().slice(0, 120) : "",
      reason: typeof v.reason === "string" ? v.reason.trim().slice(0, 80) : "",
    });
  }
  if (!out.size) throw new Error("AI 结论全部无效");
  return out;
}

/* ------------------------------------------------------------------ *
 * 队列
 * ------------------------------------------------------------------ */

function scheduleRetry(row: Pick<PendingRow, "id" | "ai_attempts">, error: string): void {
  const attempts = row.ai_attempts + 1;
  const now = nowIso();
  if (attempts > RETRY_MINUTES.length) {
    run("UPDATE mentions SET ai_status = 'failed', ai_attempts = ?, ai_error = ?, ai_next_at = NULL, updated_at = ? WHERE id = ?", attempts, error.slice(0, 300), now, row.id);
    return;
  }
  const next = new Date(Date.now() + RETRY_MINUTES[attempts - 1]! * 60_000).toISOString();
  run("UPDATE mentions SET ai_attempts = ?, ai_error = ?, ai_next_at = ? WHERE id = ?", attempts, error.slice(0, 300), next, row.id);
}

async function callModel(system: string, user: string, s: AiSettings, count: number): Promise<{ content: string; model: string; usage?: TokenUsage | null }> {
  if (caller) return caller({ system, user }, s);
  // 每条结论约 150–200 个 token，按批量留足余量（有的模型不接受过大的 max_tokens）
  const r = await chatCompletion(s, { system, user }, { maxTokens: 300 + 260 * count });
  return { content: r.content, model: r.model, usage: r.usage };
}

async function analyzeBatch(project: ProjectRow, rows: PendingRow[], s: AiSettings): Promise<void> {
  const system = buildSystemPrompt(project, examplesFor(project.id));
  const user = buildUserPayload(rows, projectTerms(project));
  let called = false;
  try {
    const { content, model, usage } = await callModel(system, user, s, rows.length);
    called = true;
    // 用量按设置里的模型名记（单价按它查）；拿到了回复就算成功调用，后面解析失败也已经计费
    recordAiUsage({ purpose: "sentiment", model: s.model, usage, items: rows.length, ok: true });
    const verdicts = parseVerdicts(content, rows.map((_, i) => i));
    const now = nowIso();
    rows.forEach((row, index) => {
      const v = verdicts.get(index);
      if (!v) {
        scheduleRetry(row, "AI 漏判了这一条");
        return;
      }
      run(
        `UPDATE mentions SET ai_status = 'done', relevant = ?, sentiment = ?, category = ?, risk = ?, publisher = ?, ai_summary = ?, ai_reason = ?,
           ai_model = ?, ai_at = ?, ai_error = NULL, ai_next_at = NULL, ai_attempts = ai_attempts + 1, updated_at = ? WHERE id = ?`,
        v.relevant ? 1 : 0, v.score, v.category, v.risk, v.publisher, v.summary || null, v.reason || null, model, now, now, row.id,
      );
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!called) recordAiUsage({ purpose: "sentiment", model: s.model, usage: usageOfError(err), items: rows.length, ok: false });
    console.error(`[ai] 项目「${project.name}」研判失败：${msg}`);
    for (const row of rows) scheduleRetry(row, msg);
  }
}

let draining = false;
let lastBlockReason: string | null = null;

/** AI 暂停的原因（未配置、额度用完），给界面展示 */
export function aiBlockReason(): string | null {
  return lastBlockReason;
}

/** 处理到期的待研判命中，返回本轮处理条数。 */
export async function drainAiQueue(opts: { maxRows?: number } = {}): Promise<number> {
  if (draining) return 0;
  draining = true;
  try {
    const s = getAiSettings();
    if (!caller && !aiReady(s)) {
      lastBlockReason = s.enabled ? "AI 未配置（系统设置 → AI 模型）" : "AI 研判已关闭";
      return 0;
    }
    const budget = s.dailyLimit - aiUsedToday();
    if (budget <= 0) {
      lastBlockReason = `今日研判已达上限（${s.dailyLimit} 条），明天自动继续`;
      return 0;
    }
    lastBlockReason = null;
    const now = Date.now();
    const rows = all<PendingRow>(
      `SELECT m.id, m.project_id, m.ai_attempts, m.published_at, i.title, i.summary, COALESCE(b.content, '') AS content, i.author, i.site_name, i.platform,
              COALESCE(b.comments, '[]') AS comments, i.metrics
         FROM mentions m JOIN items i ON i.id = m.item_id LEFT JOIN item_bodies b ON b.item_id = i.id
        WHERE m.ai_status = 'pending' AND m.deleted_at IS NULL AND (m.ai_next_at IS NULL OR m.ai_next_at <= ?)
          AND (i.content_status != 'pending' OR m.matched_at <= ?)
        ORDER BY m.id DESC LIMIT ?`,
      new Date(now).toISOString(),
      new Date(now - CONTENT_WAIT_MS).toISOString(),
      Math.min(opts.maxRows ?? 64, budget),
    );
    if (!rows.length) return 0;
    const byProject = new Map<number, PendingRow[]>();
    for (const r of rows) byProject.set(r.project_id, [...(byProject.get(r.project_id) ?? []), r]);
    for (const [projectId, list] of byProject) {
      const project = getProject(projectId);
      if (!project || !project.aiEnabled) {
        for (const r of list) run("UPDATE mentions SET ai_status = 'skipped', ai_next_at = NULL, updated_at = ? WHERE id = ?", nowIso(), r.id);
        continue;
      }
      for (let i = 0; i < list.length; i += s.batchSize) await analyzeBatch(project, list.slice(i, i + s.batchSize), s);
    }
    return rows.length;
  } finally {
    draining = false;
  }
}

let kickTimer: NodeJS.Timeout | null = null;
let loop: NodeJS.Timeout | null = null;

/** 有新命中时尽快研判（2 秒防抖，把同一批采集的命中合成一批）。 */
export function kickAi(): void {
  if (kickTimer) return;
  kickTimer = setTimeout(() => {
    kickTimer = null;
    void drainAiQueue()
      .then((n) => {
        if (n > 0) kickAi();
      })
      .catch((err) => console.error("[ai] 研判队列出错:", err instanceof Error ? err.message : err));
  }, 2_000);
  kickTimer.unref?.();
}

export function startAiWorker(intervalMs = 30_000): void {
  if (loop) return;
  loop = setInterval(() => kickAi(), intervalMs);
  loop.unref?.();
  kickAi();
}

export function stopAiWorker(): void {
  if (loop) clearInterval(loop);
  loop = null;
  if (kickTimer) clearTimeout(kickTimer);
  kickTimer = null;
}

export function pendingAiCount(): number {
  return get<{ n: number }>("SELECT COUNT(*) AS n FROM mentions WHERE ai_status = 'pending' AND deleted_at IS NULL")?.n ?? 0;
}

/** 重新研判：清掉 AI 结论（人工校正保留），重新排队。 */
export function requeueMentions(where: { mentionId?: number; ids?: number[]; projectId?: number; onlyFailed?: boolean }): number {
  const clauses: string[] = ["deleted_at IS NULL"];
  const params: (string | number)[] = [];
  if (where.ids) {
    if (!where.ids.length) return 0;
    clauses.push(`id IN (${where.ids.map(() => "?").join(",")})`);
    params.push(...where.ids);
  }
  if (where.mentionId) {
    clauses.push("id = ?");
    params.push(where.mentionId);
  }
  if (where.projectId) {
    clauses.push("project_id = ?");
    params.push(where.projectId);
  }
  if (where.onlyFailed) clauses.push("ai_status IN ('failed', 'skipped')");
  if (clauses.length < 2) return 0;
  const r = run(
    `UPDATE mentions SET ai_status = 'pending', ai_attempts = 0, ai_next_at = NULL, ai_error = NULL, updated_at = ? WHERE ${clauses.join(" AND ")}`,
    nowIso(),
    ...params,
  );
  if (r.changes) kickAi();
  return r.changes;
}
