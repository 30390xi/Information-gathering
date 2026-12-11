/**
 * AI 用量：每次调用后按「北京时间日期 × 是否高峰 × 用途 × 模型」累加到 ai_usage，
 * 统计时按当前单价估算费用（单价改了，历史费用跟着按新单价重算）。
 *
 * Token 用量取自接口返回的 usage（prompt / completion，DeepSeek 另有缓存命中数）；
 * 联网搜索、正文兜底按次计费，只有返回了结果的成功调用才计费。
 * 高峰时段按 DeepSeek 的规则：周一至周五北京时间 9:00–12:00、14:00–18:00（法定节假日无法识别，按工作日算，估算会略高）。
 */
import { all, run } from "../db.ts";
import { getAiPricing, priceOf } from "../settings.ts";
import { TOOL_PURPOSES, type AiPricing, type AiUsageBucket, type AiUsagePurpose, type AiUsageStats, type ModelPrice } from "../../shared/types.ts";

export type TokenUsage = { prompt: number; completion: number; cacheHit: number };

const BJ = 8 * 3_600_000;

function beijingDayOf(d: Date): string {
  return new Date(d.getTime() + BJ).toISOString().slice(0, 10);
}

/** DeepSeek 的高峰时段：周一至周五 9:00–12:00、14:00–18:00（北京时间） */
export function isPeak(d: Date): boolean {
  const t = new Date(d.getTime() + BJ);
  const wd = t.getUTCDay();
  if (wd === 0 || wd === 6) return false;
  const m = t.getUTCHours() * 60 + t.getUTCMinutes();
  return (m >= 9 * 60 && m < 12 * 60) || (m >= 14 * 60 && m < 18 * 60);
}

/** 从 OpenAI 兼容接口的 usage 里取 Token 数（DeepSeek 用 prompt_cache_hit_tokens，OpenAI 用 prompt_tokens_details.cached_tokens） */
export function parseUsage(u: unknown): TokenUsage | null {
  if (!u || typeof u !== "object") return null;
  const o = u as Record<string, unknown>;
  const n = (v: unknown) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Math.round(Number(v)) : 0);
  const prompt = n(o.prompt_tokens);
  const completion = n(o.completion_tokens);
  const details = o.prompt_tokens_details && typeof o.prompt_tokens_details === "object" ? (o.prompt_tokens_details as Record<string, unknown>) : {};
  const cacheHit = Math.min(prompt, n(o.prompt_cache_hit_tokens ?? details.cached_tokens));
  return prompt || completion ? { prompt, completion, cacheHit } : null;
}

export type UsageEvent = {
  purpose: AiUsagePurpose;
  /** 设置里填的模型名（单价按它查）；联网搜索、正文兜底记 deepseek */
  model: string;
  usage?: TokenUsage | null;
  /** 研判的条数 */
  items?: number;
  /** 调用是否成功拿到了回复 */
  ok: boolean;
  /** 按次计费的调用是否计费（返回了结果） */
  billable?: boolean;
  at?: Date;
};

/** 记一次调用。出错只打日志，绝不影响研判、采集等主流程。 */
export function recordAiUsage(e: UsageEvent): void {
  const at = e.at ?? new Date();
  const u = e.usage ?? { prompt: 0, completion: 0, cacheHit: 0 };
  try {
    run(
      `INSERT INTO ai_usage (day, peak, purpose, model, calls, failed, items, prompt_tokens, cache_hit_tokens, completion_tokens, billable)
       VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(day, peak, purpose, model) DO UPDATE SET
         calls = calls + 1,
         failed = failed + excluded.failed,
         items = items + excluded.items,
         prompt_tokens = prompt_tokens + excluded.prompt_tokens,
         cache_hit_tokens = cache_hit_tokens + excluded.cache_hit_tokens,
         completion_tokens = completion_tokens + excluded.completion_tokens,
         billable = billable + excluded.billable`,
      beijingDayOf(at),
      isPeak(at) ? 1 : 0,
      e.purpose,
      (e.model || "unknown").slice(0, 80),
      e.ok ? 0 : 1,
      Math.max(0, Math.round(e.items ?? 0)),
      u.prompt,
      Math.min(u.cacheHit, u.prompt),
      u.completion,
      e.billable ? 1 : 0,
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    // 只做解析的单元测试没有建表，忽略
    if (!msg.includes("no such table")) console.error("[ai] 记录用量失败:", msg);
  }
}

/* ------------------------------------------------------------------ *
 * 统计
 * ------------------------------------------------------------------ */

type UsageRow = {
  day: string;
  peak: number;
  purpose: string;
  model: string;
  calls: number;
  failed: number;
  items: number;
  prompt_tokens: number;
  cache_hit_tokens: number;
  completion_tokens: number;
  billable: number;
};

const emptyBucket = (): AiUsageBucket => ({ calls: 0, failed: 0, items: 0, prompt: 0, cacheHit: 0, completion: 0, peakTokens: 0, billable: 0, cost: 0 });

/** 一行用量的费用（元）；按 Token 计费但模型没有单价时返回 null */
export function rowCost(r: Pick<UsageRow, "peak" | "purpose" | "model" | "prompt_tokens" | "cache_hit_tokens" | "completion_tokens" | "billable">, pricing: AiPricing): number | null {
  if (r.purpose === "search" || r.purpose === "fetch") return (r.billable * pricing[r.purpose]) / 1000;
  const p: ModelPrice | null = priceOf(r.model, pricing);
  if (!p) return r.prompt_tokens || r.completion_tokens ? null : 0;
  const miss = Math.max(0, r.prompt_tokens - r.cache_hit_tokens);
  const base = (r.cache_hit_tokens * p.cacheHit + miss * p.cacheMiss + r.completion_tokens * p.output) / 1_000_000;
  return base * (r.peak ? p.peakMultiplier : 1);
}

function add(b: AiUsageBucket, r: UsageRow, cost: number | null): void {
  b.calls += r.calls;
  b.failed += r.failed;
  b.items += r.items;
  b.prompt += r.prompt_tokens;
  b.cacheHit += r.cache_hit_tokens;
  b.completion += r.completion_tokens;
  if (r.peak) b.peakTokens += r.prompt_tokens + r.completion_tokens;
  b.billable += r.billable;
  b.cost += cost ?? 0;
}

function round(b: AiUsageBucket): AiUsageBucket {
  // 保留到 0.000001 元：一次测试连接只花几厘钱，四舍五入到分会变成 0；显示时再格式化
  return { ...b, cost: Math.round(b.cost * 1_000_000) / 1_000_000 };
}

export function aiUsageStats(daysRaw: number, now = new Date()): AiUsageStats {
  const days = Math.min(Math.max(Math.round(daysRaw) || 7, 1), 90);
  const to = beijingDayOf(now);
  const dayList: string[] = [];
  for (let i = days - 1; i >= 0; i -= 1) dayList.push(beijingDayOf(new Date(now.getTime() - i * 86_400_000)));
  const from = dayList[0]!;
  const rows = all<UsageRow>("SELECT * FROM ai_usage WHERE day >= ? AND day <= ? ORDER BY day", from, to);
  const pricing = getAiPricing();

  const total = emptyBucket();
  const today = emptyBucket();
  const daily = new Map(dayList.map((d) => [d, emptyBucket()]));
  const byPurpose = new Map<AiUsagePurpose, AiUsageBucket>();
  const byModel = new Map<string, AiUsageBucket>();
  const missing = new Set<string>();

  for (const r of rows) {
    const cost = rowCost(r, pricing);
    if (cost === null) missing.add(r.model);
    add(total, r, cost);
    if (r.day === to) add(today, r, cost);
    const d = daily.get(r.day);
    if (d) add(d, r, cost);
    const purpose = r.purpose as AiUsagePurpose;
    if (!byPurpose.has(purpose)) byPurpose.set(purpose, emptyBucket());
    add(byPurpose.get(purpose)!, r, cost);
    if (!TOOL_PURPOSES.includes(purpose)) {
      if (!byModel.has(r.model)) byModel.set(r.model, emptyBucket());
      add(byModel.get(r.model)!, r, cost);
    }
  }

  const order: AiUsagePurpose[] = ["sentiment", "brief", "test", "search", "fetch"];
  return {
    days,
    from,
    to,
    total: round(total),
    today: round(today),
    daily: [...daily].map(([day, b]) => ({ day, ...round(b) })),
    byPurpose: order.filter((p) => byPurpose.has(p)).map((purpose) => ({ purpose, ...round(byPurpose.get(purpose)!) })),
    byModel: [...byModel]
      .sort((a, b) => b[1].prompt + b[1].completion - (a[1].prompt + a[1].completion))
      .map(([model, b]) => ({ model, price: priceOf(model, pricing), ...round(b) })),
    monthly: Math.round((total.cost / days) * 30 * 100) / 100,
    missingPrice: [...missing],
    pricing,
  };
}

/** 清理已删除或填错的模型历史用量记录（不含 search / fetch 工具记录） */
export function deleteAiModelUsage(model: string): number {
  const key = model.trim().toLowerCase();
  if (!key) return 0;
  return run("DELETE FROM ai_usage WHERE lower(model) = ? AND purpose NOT IN ('search', 'fetch')", key).changes;
}
