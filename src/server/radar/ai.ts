/**
 * 监控任务的 AI 相关性判定。
 *
 * 规则（关键词）负责粗筛，AI 只判断「这条内容是否真的符合用户写的关注点」：
 * 输出 relevant / score(0-100) / reason，低于阈值的命中被折叠且不通知。
 *
 * 队列就是 monitor_hits 里 ai_status = 'pending' 的行：重启后接着判，失败按 1/5/15 分钟重试三次。
 * 用户在时间线里点「不相关」的标题会作为反例带进提示词，让判定越用越准。
 */
import { all, get, run } from "../db.ts";
import { aiReady, getAiSettings, type AiSettings } from "../enrich/ai-settings.ts";
import { requestAiText } from "../enrich/ai-client.ts";
import { finishAiJob, recordAiBatch, startAiJob } from "../enrich/ai-telemetry.ts";
import { getMonitor, type StoredMonitor } from "./store.ts";
import { computeNotifyAfter } from "./timeutil.ts";
import { loadDocs, sourceNames } from "./matcher.ts";

export type AiCaller = (prompt: { system: string; user: string }, settings: AiSettings) => Promise<string>;

let caller: AiCaller | null = null;
/** 测试用：替换真实的模型调用。 */
export function setRadarAiCaller(fn: AiCaller | null): void {
  caller = fn;
}

const BATCH = 8;
const RETRY_MINUTES = [1, 5, 15];

export type Verdict = { index: number; relevant: boolean; score: number; reason: string };

export function buildRelevancePrompt(m: Pick<StoredMonitor, "name" | "ai">, negatives: string[]): string {
  const lines = [
    "你是「信息雷达」的相关性判定员。用户设置了一个监控任务，系统已经用关键词粗筛出候选内容，你只需判断每条内容是否真正符合用户的关注点。",
    "",
    `监控任务：${m.name}`,
    `用户的关注点：${m.ai.intent}`,
  ];
  if (negatives.length) {
    lines.push("", "用户之前标记为「不相关」的例子（类似的内容应判为不相关）：", ...negatives.map((t) => `- ${t}`));
  }
  lines.push(
    "",
    "评分标准（score，0-100）：90 以上正中关注点；60-89 明确相关；30-59 只是沾边；30 以下无关。",
    "relevant 只在内容确实是用户想看的时候为 true；标题党、广告、招聘、与关注点无关的同名词都判 false。",
    '只输出 JSON 数组，每条形如 {"index":0,"relevant":true,"score":85,"reason":"不超过 30 字的中文理由"}，不要输出其它文字。',
  );
  return lines.join("\n");
}

export function parseVerdicts(content: string, expected: number[]): Map<number, Verdict> {
  const jsonText = /\[[\s\S]*\]/.exec(content)?.[0];
  if (!jsonText) throw new Error("AI 未返回 JSON 数组");
  const arr = JSON.parse(jsonText) as unknown;
  if (!Array.isArray(arr)) throw new Error("AI 返回的不是数组");
  const allowed = new Set(expected);
  const out = new Map<number, Verdict>();
  for (const raw of arr) {
    if (!raw || typeof raw !== "object") continue;
    const v = raw as Record<string, unknown>;
    const index = Number(v.index);
    if (!Number.isInteger(index) || !allowed.has(index) || out.has(index)) continue;
    if (typeof v.relevant !== "boolean") continue;
    const score = Number(v.score);
    if (!Number.isFinite(score)) continue;
    out.set(index, {
      index,
      relevant: v.relevant,
      score: Math.min(100, Math.max(0, Math.round(score))),
      reason: typeof v.reason === "string" ? v.reason.trim().slice(0, 80) : "",
    });
  }
  if (!out.size) throw new Error("AI 结论全部无效");
  return out;
}

async function callModel(system: string, user: string, s: AiSettings): Promise<string> {
  if (caller) return caller({ system, user }, s);
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), Math.max(10, s.timeoutSec * 2) * 1000);
  try {
    const { content } = await requestAiText(s, { system, user }, { signal: ac.signal, errorLabel: "雷达 AI" });
    return content;
  } finally {
    clearTimeout(timer);
  }
}

type PendingRow = { id: number; monitor_id: number; item_id: number; ai_attempts: number; notify_status: string };

/** 按失败策略收尾：keep 照常通知，drop 不通知；两种都保留在时间线里。 */
function settleWithoutAi(hitIds: number[], m: StoredMonitor | null, status: "failed" | "skipped", reason: string): void {
  const now = new Date();
  for (const id of hitIds) {
    const keep = !m || m.ai.onFailure === "keep";
    run(
      `UPDATE monitor_hits SET ai_status = ?, ai_reason = ?, ai_next_at = NULL,
         notify_status = CASE WHEN notify_status = 'waiting' THEN ? ELSE notify_status END,
         notify_after = CASE WHEN notify_status = 'waiting' AND ? = 'pending' THEN ? ELSE notify_after END
       WHERE id = ?`,
      status, reason.slice(0, 200), keep ? "pending" : "skipped", keep ? "pending" : "skipped",
      m ? computeNotifyAfter(m.notify, now) : now.toISOString(), id,
    );
  }
}

function judgedToday(monitorId: number): number {
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  return get<{ n: number }>(
    "SELECT COUNT(*) AS n FROM monitor_hits WHERE monitor_id = ? AND ai_status IN ('relevant','irrelevant') AND matched_at >= ?",
    monitorId,
    start.toISOString(),
  )?.n ?? 0;
}

function negativesFor(monitorId: number): string[] {
  return all<{ title: string }>(
    `SELECT i.title FROM monitor_hits h JOIN items i ON i.id = h.item_id
      WHERE h.monitor_id = ? AND h.state = 'dismissed' ORDER BY h.id DESC LIMIT 5`,
    monitorId,
  ).map((r) => r.title.slice(0, 60));
}

async function judgeBatch(m: StoredMonitor, rows: PendingRow[], s: AiSettings, jobId: string | null): Promise<void> {
  const docs = new Map(loadDocs(rows.map((r) => r.item_id)).map((d) => [d.id, d]));
  const names = sourceNames([...docs.values()].map((d) => d.sourceId));
  const live = rows.filter((r) => docs.has(r.item_id));
  const gone = rows.filter((r) => !docs.has(r.item_id)).map((r) => r.id);
  if (gone.length) settleWithoutAi(gone, m, "skipped", "条目已不存在");
  if (!live.length) return;
  const payload = live.map((r, index) => {
    const d = docs.get(r.item_id)!;
    const body = (d.summary || d.content).replace(/\s+/g, " ").slice(0, 300);
    return { index, title: d.title.slice(0, 160), source: names.get(d.sourceId) ?? d.sourceId, published: d.publishedAt?.slice(0, 16) ?? "", summary: body };
  });
  const now = new Date();
  try {
    const content = await callModel(buildRelevancePrompt(m, negativesFor(m.id)), JSON.stringify(payload), s);
    const verdicts = parseVerdicts(content, payload.map((p) => p.index));
    let kept = 0;
    let rejected = 0;
    const events: { title: string; keep: boolean; kind: string; category: string; quality: number | null; reason: string; at: string }[] = [];
    live.forEach((r, index) => {
      const v = verdicts.get(index);
      if (!v) {
        retryOrFail(r, m, "AI 漏判了这一条");
        return;
      }
      const relevant = v.relevant && v.score >= m.ai.minScore;
      if (relevant) kept += 1;
      else rejected += 1;
      events.push({ title: payload[index]!.title, keep: relevant, kind: "radar", category: m.name, quality: Math.max(1, Math.round(v.score / 20)), reason: v.reason, at: now.toISOString() });
      run(
        `UPDATE monitor_hits SET ai_status = ?, ai_score = ?, ai_reason = ?, ai_next_at = NULL, ai_attempts = ai_attempts + 1,
           state = CASE WHEN ? THEN state ELSE 'suppressed' END,
           notify_status = CASE WHEN notify_status = 'waiting' THEN (CASE WHEN ? THEN 'pending' ELSE 'skipped' END) ELSE notify_status END,
           notify_after = CASE WHEN notify_status = 'waiting' AND ? THEN ? ELSE notify_after END
         WHERE id = ?`,
        relevant ? "relevant" : "irrelevant", v.score, v.reason || null, relevant ? 1 : 0, relevant ? 1 : 0, relevant ? 1 : 0,
        computeNotifyAfter(m.notify, now), r.id,
      );
    });
    if (jobId) recordAiBatch(jobId, { events, kept, rejected, failed: live.length - kept - rejected, ttfbMs: null });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    for (const r of live) retryOrFail(r, m, msg);
    if (jobId) recordAiBatch(jobId, { events: [], kept: 0, rejected: 0, failed: live.length, ttfbMs: null });
  }
}

function retryOrFail(r: PendingRow, m: StoredMonitor, reason: string): void {
  const attempts = r.ai_attempts + 1;
  if (attempts > RETRY_MINUTES.length) {
    settleWithoutAi([r.id], m, "failed", `AI 判定失败：${reason}`);
    run("UPDATE monitor_hits SET ai_attempts = ? WHERE id = ?", attempts, r.id);
    return;
  }
  const next = new Date(Date.now() + RETRY_MINUTES[attempts - 1]! * 60_000).toISOString();
  run("UPDATE monitor_hits SET ai_attempts = ?, ai_next_at = ?, ai_reason = ? WHERE id = ?", attempts, next, reason.slice(0, 200), r.id);
}

let draining = false;

/** 处理到期的待判命中，返回本轮处理的条数。 */
export async function drainAiQueue(opts: { maxRows?: number } = {}): Promise<number> {
  if (draining) return 0;
  draining = true;
  try {
    const rows = all<PendingRow>(
      `SELECT id, monitor_id, item_id, ai_attempts, notify_status FROM monitor_hits
        WHERE ai_status = 'pending' AND (ai_next_at IS NULL OR ai_next_at <= ?)
        ORDER BY id LIMIT ?`,
      new Date().toISOString(),
      opts.maxRows ?? 96,
    );
    if (!rows.length) return 0;
    const s = getAiSettings();
    const byMonitor = new Map<number, PendingRow[]>();
    for (const r of rows) byMonitor.set(r.monitor_id, [...(byMonitor.get(r.monitor_id) ?? []), r]);

    if (!aiReady(s) && !caller) {
      for (const [monitorId, list] of byMonitor) settleWithoutAi(list.map((r) => r.id), getMonitor(monitorId), "failed", "站点未配置 AI 引擎");
      return rows.length;
    }

    const jobId = startAiJob({ stage: "queue", label: "信息雷达 · 相关性判定", model: s.model, total: rows.length, totalBatches: Math.ceil(rows.length / BATCH) });
    try {
      for (const [monitorId, list] of byMonitor) {
        const m = getMonitor(monitorId);
        if (!m || !m.ai.enabled) {
          settleWithoutAi(list.map((r) => r.id), m, "skipped", "监控任务已关闭 AI 判定");
          continue;
        }
        const budget = m.ai.maxPerDay - judgedToday(monitorId);
        const allowed = Math.max(0, budget);
        if (allowed < list.length) settleWithoutAi(list.slice(allowed).map((r) => r.id), m, "skipped", "超出每日 AI 判定额度");
        const work = list.slice(0, allowed);
        for (let i = 0; i < work.length; i += BATCH) await judgeBatch(m, work.slice(i, i + BATCH), s, jobId);
      }
      finishAiJob(jobId);
    } catch (err) {
      finishAiJob(jobId, { error: err instanceof Error ? err.message : String(err) });
      throw err;
    }
    return rows.length;
  } finally {
    draining = false;
  }
}

let kickTimer: NodeJS.Timeout | null = null;
let loop: NodeJS.Timeout | null = null;
let onSettled: (() => void) | null = null;

/** 有新命中时尽快判（1 秒防抖，把同一批采集的命中合成一批）。 */
export function kickAi(): void {
  if (kickTimer) return;
  kickTimer = setTimeout(() => {
    kickTimer = null;
    drainAiQueue()
      .then((n) => {
        if (n && onSettled) onSettled();
      })
      .catch((err) => console.error("[radar] AI 判定失败:", err instanceof Error ? err.message : err));
  }, 1_000);
  kickTimer.unref?.();
}

export function startAiWorker(afterJudged: () => void, intervalMs = 20_000): void {
  onSettled = afterJudged;
  if (loop) return;
  loop = setInterval(() => kickAi(), intervalMs);
  loop.unref?.();
}

export function pendingAiCount(): number {
  return get<{ n: number }>("SELECT COUNT(*) AS n FROM monitor_hits WHERE ai_status = 'pending'")?.n ?? 0;
}
