/**
 * 监控任务的业务流程：校验配置 → 写库 → 同步主动搜索任务 → 回填历史。
 */
import { all, get, run, tx } from "../db.ts";
import { config, isPublicSite } from "../config.ts";
import { normalizeScope, suggestQueries, validateRule, type RuleIssue } from "../../shared/radar-rule.ts";
import {
  DEFAULT_MONITOR_AI,
  DEFAULT_MONITOR_NOTIFY,
  DEFAULT_MONITOR_SEARCH,
  type MonitorConfig,
  type MonitorView,
  type NotifyChannel,
  type NotifyMode,
} from "../../shared/radar-types.ts";
import { validateWebhookUrl } from "../webhook.ts";
import { getUserPushConfig } from "../user-push.ts";
import { backfillMonitor } from "./matcher.ts";
import { listRadarProviders, providerLabel } from "./providers.ts";
import {
  countMonitors,
  deleteMonitorRow,
  getMonitor,
  insertMonitor,
  listMonitorRows,
  monitorStats,
  rowToMonitor,
  setMonitorEnabled,
  tasksFor,
  toView,
  updateMonitorRow,
  type Owner,
  type StoredMonitor,
} from "./store.ts";
import { isValidTimezone, parseHHMM, parseQuiet } from "./timeutil.ts";

/** owner = null 是站级（管理员）；personal = 公开站登录用户的个人空间，受配额限制。 */
export type MonitorScope = { owner: Owner; personal: boolean };

export type MonitorInputResult =
  | { ok: true; config: MonitorConfig; warnings: string[] }
  | { ok: false; errors: RuleIssue[] };

function str(v: unknown, max: number): string {
  return typeof v === "string" ? v.trim().slice(0, max) : "";
}

function int(v: unknown, fallback: number, min: number, max: number): number {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function cleanQueries(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  const out: string[] = [];
  for (const q of v) {
    const s = typeof q === "string" ? q.trim().replace(/\s+/g, " ").slice(0, 80) : "";
    if (s && !out.some((x) => x.toLowerCase() === s.toLowerCase())) out.push(s);
  }
  return out.slice(0, 10);
}

export function telegramReady(): boolean {
  return Boolean(config.telegramBotToken && config.telegramChatId);
}

/** 主动搜索任务的实际间隔：取监控设置、搜索源下限、全局下限（个人空间还有更高的下限）中最大的。 */
export function effectiveInterval(intervalSec: number, providerMin: number, personal: boolean): number {
  return Math.max(intervalSec, providerMin, config.radarMinIntervalSec, personal ? config.radarUserMinIntervalSec : 0);
}

export function normalizeMonitorInput(input: unknown, scope: MonitorScope, existing?: StoredMonitor | null): MonitorInputResult {
  const errors: RuleIssue[] = [];
  const warnings: string[] = [];
  const raw = input && typeof input === "object" && !Array.isArray(input) ? (input as Record<string, unknown>) : {};

  const name = str(raw.name, 60);
  if (!name) errors.push({ path: "name", message: "请填写监控任务名称" });

  const ruleRes = validateRule(raw.rule);
  if (!ruleRes.ok) errors.push(...ruleRes.errors);

  const sources = normalizeScope(raw.sources);
  if (sources.mode !== "all") {
    const known = new Set(all<{ id: string }>("SELECT id FROM sources").map((r) => r.id));
    const unknown = sources.ids.filter((id) => !id.endsWith("*") && !known.has(id));
    if (unknown.length) warnings.push(`以下来源不存在，将被忽略：${unknown.join("、")}`);
  }

  // ---- 主动搜索 ----
  const searchRaw = raw.search && typeof raw.search === "object" ? (raw.search as Record<string, unknown>) : {};
  const providerInfos = new Map(listRadarProviders().map((p) => [p.id, p]));
  const providers: string[] = [];
  for (const p of Array.isArray(searchRaw.providers) ? searchRaw.providers : []) {
    const id = typeof p === "string" ? p.trim() : "";
    if (!id || providers.includes(id)) continue;
    const info = providerInfos.get(id);
    if (!info) {
      errors.push({ path: "search.providers", message: `搜索源不存在或未启用：${id}` });
      continue;
    }
    if (scope.personal && !info.personalAllowed) {
      errors.push({ path: "search.providers", message: `个人空间不能使用搜索源：${info.label}` });
      continue;
    }
    if (!info.available) warnings.push(`${info.label} 当前不可用（${info.reason ?? "未就绪"}），任务会先失败重试`);
    providers.push(id);
  }
  let queries = cleanQueries(searchRaw.queries);
  if (providers.length && !queries.length && ruleRes.ok) {
    queries = suggestQueries(ruleRes.rule, 3);
    if (queries.length) warnings.push(`未填写搜索词，已按规则生成：${queries.join("、")}`);
  }
  if (providers.length && !queries.length) errors.push({ path: "search.queries", message: "选择了主动搜索源，但没有搜索词" });
  const maxTasks = scope.personal ? config.radarUserMaxTasks : config.radarMaxTasksPerMonitor;
  if (providers.length * queries.length > maxTasks) {
    errors.push({ path: "search", message: `搜索词 × 搜索源 = ${providers.length * queries.length} 个任务，超过上限 ${maxTasks}` });
  }
  const minInterval = Math.max(config.radarMinIntervalSec, scope.personal ? config.radarUserMinIntervalSec : 0);
  const intervalSec = int(searchRaw.intervalSec, DEFAULT_MONITOR_SEARCH.intervalSec, minInterval, 7 * 86_400);
  if (Number(searchRaw.intervalSec) < minInterval) warnings.push(`主动搜索频率已调整为不低于 ${Math.round(minInterval / 60)} 分钟`);

  // ---- AI ----
  const aiRaw = raw.ai && typeof raw.ai === "object" ? (raw.ai as Record<string, unknown>) : {};
  let aiEnabled = aiRaw.enabled === true;
  const intent = str(aiRaw.intent, 600);
  if (aiEnabled && scope.personal && !config.radarUserAi) {
    aiEnabled = false;
    warnings.push("站点未开放个人监控的 AI 判定，已关闭");
  }
  if (aiEnabled && !intent) errors.push({ path: "ai.intent", message: "开启 AI 判定时请描述想要什么、不要什么" });
  const ai = {
    enabled: aiEnabled,
    intent,
    minScore: int(aiRaw.minScore, DEFAULT_MONITOR_AI.minScore, 0, 100),
    onFailure: aiRaw.onFailure === "drop" ? ("drop" as const) : ("keep" as const),
    maxPerDay: int(aiRaw.maxPerDay, DEFAULT_MONITOR_AI.maxPerDay, 1, 5000),
  };

  // ---- 通知 ----
  const nRaw = raw.notify && typeof raw.notify === "object" ? (raw.notify as Record<string, unknown>) : {};
  const modes: NotifyMode[] = ["off", "instant", "batch", "daily"];
  const mode = modes.includes(nRaw.mode as NotifyMode) ? (nRaw.mode as NotifyMode) : "off";
  let channel: NotifyChannel = (["default", "telegram", "webhook", "personal"] as const).includes(nRaw.channel as NotifyChannel)
    ? (nRaw.channel as NotifyChannel)
    : scope.owner === null ? "default" : "personal";
  if (scope.owner !== null) channel = "personal";
  else if (channel === "personal") channel = "default";
  const dailyAt = str(nRaw.dailyAt, 5) || DEFAULT_MONITOR_NOTIFY.dailyAt;
  if (parseHHMM(dailyAt) === null) errors.push({ path: "notify.dailyAt", message: "每日发送时间格式应为 HH:MM" });
  const quietHours = str(nRaw.quietHours, 11);
  if (quietHours && !parseQuiet(quietHours)) errors.push({ path: "notify.quietHours", message: "免打扰时段格式应为 HH:MM-HH:MM" });
  const timezone = str(nRaw.timezone, 64) || DEFAULT_MONITOR_NOTIFY.timezone;
  if (!isValidTimezone(timezone)) errors.push({ path: "notify.timezone", message: "时区无效" });
  const telegramChatId = str(nRaw.telegramChatId, 64);
  if (telegramChatId && !/^(-?\d+|@[A-Za-z0-9_]{4,})$/.test(telegramChatId)) errors.push({ path: "notify.telegramChatId", message: "Chat ID 应为数字或 @频道名" });
  const webhookUrl = str(nRaw.webhookUrl, 500);
  if (mode !== "off" && channel === "webhook") {
    if (!webhookUrl) errors.push({ path: "notify.webhookUrl", message: "请填写 Webhook 地址" });
    else {
      try {
        validateWebhookUrl(webhookUrl);
      } catch (err) {
        errors.push({ path: "notify.webhookUrl", message: err instanceof Error ? err.message : "Webhook 地址无效" });
      }
    }
  }
  // 密钥只写不读：留空沿用旧值，clearWebhookSecret 显式清空
  const webhookSecret = nRaw.clearWebhookSecret === true ? "" : str(nRaw.webhookSecret, 200) || existing?.notify.webhookSecret || "";
  const notify = {
    mode,
    channel,
    batchMinutes: int(nRaw.batchMinutes, DEFAULT_MONITOR_NOTIFY.batchMinutes, 5, 1440),
    dailyAt,
    quietHours,
    timezone,
    maxPerHour: int(nRaw.maxPerHour, DEFAULT_MONITOR_NOTIFY.maxPerHour, 1, 200),
    telegramChatId,
    webhookUrl,
    webhookSecret,
  };
  if (mode !== "off") {
    if ((channel === "default" || channel === "telegram") && !config.telegramBotToken) warnings.push("站点未配置 TELEGRAM_BOT_TOKEN，Telegram 通知不会送达");
    else if (channel === "default" && !config.telegramChatId && !telegramChatId) warnings.push("站点未配置 TELEGRAM_CHAT_ID，请填写接收的 Chat ID");
    if (channel === "personal" && scope.owner !== null) {
      const pc = getUserPushConfig(scope.owner);
      const ready = pc.settings.deliverVia === "webhook" ? Boolean(pc.settings.webhookUrl) : pc.hasToken && Boolean(pc.chatId);
      if (!ready) warnings.push("你还没有配置个人通知渠道（账号与通知页），命中会记录但不会推送");
    }
  }

  if (errors.length || !ruleRes.ok) return { ok: false, errors };
  return {
    ok: true,
    warnings,
    config: {
      name,
      description: str(raw.description, 300),
      enabled: raw.enabled !== false,
      rule: ruleRes.rule,
      sources,
      search: { queries: providers.length ? queries : cleanQueries(searchRaw.queries), providers, intervalSec },
      ai,
      notify,
    },
  };
}

/** 让 monitor_tasks 与配置里的「搜索词 × 搜索源」保持一致；新任务错开几秒启动，避免一窝蜂。 */
export function syncTasks(monitorId: number, cfg: MonitorConfig, personal: boolean): void {
  const infos = new Map(listRadarProviders().map((p) => [p.id, p]));
  const desired = new Map<string, { provider: string; query: string; interval: number }>();
  for (const provider of cfg.search.providers) {
    const min = infos.get(provider)?.minIntervalSec ?? config.radarMinIntervalSec;
    for (const query of cfg.search.queries) {
      desired.set(`${provider}\u0000${query}`, { provider, query, interval: effectiveInterval(cfg.search.intervalSec, min, personal) });
    }
  }
  const now = Date.now();
  tx(() => {
    const existing = all<{ id: number; provider: string; query: string }>("SELECT id, provider, query FROM monitor_tasks WHERE monitor_id = ?", monitorId);
    for (const t of existing) {
      if (!desired.has(`${t.provider}\u0000${t.query}`)) run("DELETE FROM monitor_tasks WHERE id = ?", t.id);
    }
    let stagger = 0;
    for (const t of desired.values()) {
      const res = run(
        `INSERT INTO monitor_tasks (monitor_id, provider, query, interval_sec, next_run_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(monitor_id, provider, query) DO UPDATE SET interval_sec = excluded.interval_sec`,
        monitorId, t.provider, t.query, t.interval, new Date(now + stagger * 4_000).toISOString(), new Date(now).toISOString(),
      );
      if (res.changes) stagger += 1;
    }
  });
}

export function listMonitorViews(owner: Owner): MonitorView[] {
  const monitors = listMonitorRows(owner).map(rowToMonitor);
  const ids = monitors.map((m) => m.id);
  const stats = monitorStats(ids, monitors[0]?.notify.timezone);
  const tasks = tasksFor(ids, providerLabel);
  return monitors.map((m) => toView(m, stats.get(m.id), tasks.get(m.id)));
}

export function getMonitorView(id: number, owner: Owner): MonitorView | null {
  const m = getMonitor(id, owner);
  if (!m) return null;
  return toView(m, monitorStats([id], m.notify.timezone).get(id), tasksFor([id], providerLabel).get(id));
}

export type SaveResult =
  | { ok: true; monitor: MonitorView; warnings: string[]; backfill: { scanned: number; matched: number; inserted: number } | null }
  | { ok: false; status: 400 | 403 | 404; errors: RuleIssue[] };

export function createMonitor(input: unknown, scope: MonitorScope, opts: { backfillDays?: number } = {}): SaveResult {
  if (scope.personal && countMonitors(scope.owner) >= config.radarUserMaxMonitors) {
    return { ok: false, status: 403, errors: [{ path: "monitor", message: `个人监控任务最多 ${config.radarUserMaxMonitors} 个` }] };
  }
  const res = normalizeMonitorInput(input, scope);
  if (!res.ok) return { ok: false, status: 400, errors: res.errors };
  const id = insertMonitor(scope.owner, res.config);
  syncTasks(id, res.config, scope.personal);
  const days = opts.backfillDays ?? 7;
  const backfill = days > 0 && res.config.enabled ? backfillMonitor(id, days) : null;
  return { ok: true, monitor: getMonitorView(id, scope.owner)!, warnings: res.warnings, backfill };
}

export function updateMonitor(id: number, input: unknown, scope: MonitorScope, opts: { backfillDays?: number } = {}): SaveResult {
  const existing = getMonitor(id, scope.owner);
  if (!existing) return { ok: false, status: 404, errors: [{ path: "id", message: "监控任务不存在" }] };
  const res = normalizeMonitorInput(input, scope, existing);
  if (!res.ok) return { ok: false, status: 400, errors: res.errors };
  const ruleChanged = JSON.stringify(existing.rule) !== JSON.stringify(res.config.rule) || JSON.stringify(existing.sources) !== JSON.stringify(res.config.sources);
  updateMonitorRow(id, res.config, ruleChanged);
  syncTasks(id, res.config, scope.personal);
  const days = opts.backfillDays ?? (ruleChanged ? 7 : 0);
  const backfill = days > 0 && res.config.enabled ? backfillMonitor(id, days) : null;
  return { ok: true, monitor: getMonitorView(id, scope.owner)!, warnings: res.warnings, backfill };
}

export function toggleMonitor(id: number, scope: MonitorScope, enabled: boolean): MonitorView | null {
  if (!getMonitor(id, scope.owner)) return null;
  setMonitorEnabled(id, enabled);
  return getMonitorView(id, scope.owner);
}

export function removeMonitor(id: number, scope: MonitorScope): boolean {
  if (!getMonitor(id, scope.owner)) return false;
  deleteMonitorRow(id);
  return true;
}

/** 立即运行该监控任务的全部主动搜索（交给调度器排队执行）。 */
export function scheduleMonitorNow(id: number, scope: MonitorScope): number {
  if (!getMonitor(id, scope.owner)) return -1;
  const now = new Date();
  if (!scope.personal) return Number(run("UPDATE monitor_tasks SET next_run_at = ? WHERE monitor_id = ?", now.toISOString(), id).changes);
  // 个人空间：手动运行也不能绕过最短间隔，只把「距上次运行已超过下限」的任务提前
  const since = new Date(now.getTime() - config.radarUserMinIntervalSec * 1000).toISOString();
  return Number(run(
    "UPDATE monitor_tasks SET next_run_at = ? WHERE monitor_id = ? AND (last_run_at IS NULL OR last_run_at <= ?)",
    now.toISOString(), id, since,
  ).changes);
}

export function monitorQuota(scope: MonitorScope): { maxMonitors: number | null; maxTasks: number; minIntervalSec: number; aiAllowed: boolean; used: number } {
  return {
    maxMonitors: scope.personal ? config.radarUserMaxMonitors : null,
    maxTasks: scope.personal ? config.radarUserMaxTasks : config.radarMaxTasksPerMonitor,
    minIntervalSec: Math.max(config.radarMinIntervalSec, scope.personal ? config.radarUserMinIntervalSec : 0),
    aiAllowed: !scope.personal || config.radarUserAi,
    used: countMonitors(scope.owner),
  };
}

export function personalScopeFor(userId: number): MonitorScope {
  return { owner: userId, personal: isPublicSite };
}

/** 命中数最多的几个词：给监控卡片做「最近在命中什么」的提示。 */
export function topTerms(monitorId: number, limit = 6): { term: string; count: number }[] {
  const rows = all<{ terms: string }>("SELECT terms FROM monitor_hits WHERE monitor_id = ? AND dup_of IS NULL ORDER BY id DESC LIMIT 300", monitorId);
  const counts = new Map<string, number>();
  for (const r of rows) {
    try {
      for (const t of JSON.parse(r.terms) as string[]) counts.set(t, (counts.get(t) ?? 0) + 1);
    } catch {
      /* ignore */
    }
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, limit).map(([term, count]) => ({ term, count }));
}

export function hitCount(monitorId: number): number {
  return get<{ n: number }>("SELECT COUNT(*) AS n FROM monitor_hits WHERE monitor_id = ?", monitorId)?.n ?? 0;
}
