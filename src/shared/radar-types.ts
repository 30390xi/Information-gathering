/**
 * 信息雷达：监控任务的配置结构与接口返回结构（前后端共用）。
 */
import type { Range } from "./radar-range.ts";
import type { RuleNode, SourceScope } from "./radar-rule.ts";

export type { Range };

export type NotifyMode = "off" | "instant" | "batch" | "daily";
/** default = 站点默认 Telegram（.env 里的 Bot）；personal = 登录用户在「账号与通知」配置的渠道 */
export type NotifyChannel = "default" | "telegram" | "webhook" | "personal";

export type MonitorSearch = {
  /** 主动搜索词；留空表示只做被动匹配 */
  queries: string[];
  /** 主动搜索源 id（gnews / bingnews / hn / github / bili / weibo / external:<id>） */
  providers: string[];
  /** 主动搜索频率（秒） */
  intervalSec: number;
};

export type MonitorAi = {
  enabled: boolean;
  /** 用一两句话描述「想要什么、不要什么」，AI 按它判断相关性 */
  intent: string;
  /** 相关度低于此分（0-100）的命中被折叠、不通知 */
  minScore: number;
  /** AI 调用失败或超出额度时：keep = 按规则命中照常通知；drop = 不通知 */
  onFailure: "keep" | "drop";
  /** 每天最多送审多少条 */
  maxPerDay: number;
};

export type MonitorNotify = {
  mode: NotifyMode;
  channel: NotifyChannel;
  /** batch：攒多少分钟发一次 */
  batchMinutes: number;
  /** daily：每天几点发（HH:MM） */
  dailyAt: string;
  /** 免打扰时段 HH:MM-HH:MM，留空不启用；时段内的通知顺延到结束时发送 */
  quietHours: string;
  timezone: string;
  /** 每小时最多发几条消息 */
  maxPerHour: number;
  /** channel=telegram 时可指定发到另一个 chat（仍用站点 Bot） */
  telegramChatId: string;
  webhookUrl: string;
  /** 只写不读：接口返回时清空，用 hasWebhookSecret 表示是否已设置 */
  webhookSecret: string;
};

export type MonitorConfig = {
  name: string;
  description: string;
  enabled: boolean;
  rule: RuleNode;
  sources: SourceScope;
  search: MonitorSearch;
  ai: MonitorAi;
  notify: MonitorNotify;
};

export const SEARCH_INTERVAL_OPTIONS = [300, 600, 900, 1800, 3600, 7200, 10800, 21600, 43200, 86400] as const;

export const DEFAULT_MONITOR_SEARCH: MonitorSearch = { queries: [], providers: [], intervalSec: 1800 };
export const DEFAULT_MONITOR_AI: MonitorAi = { enabled: false, intent: "", minScore: 60, onFailure: "keep", maxPerDay: 200 };
export const DEFAULT_MONITOR_NOTIFY: MonitorNotify = {
  mode: "off",
  channel: "default",
  batchMinutes: 30,
  dailyAt: "09:00",
  quietHours: "",
  timezone: "Asia/Shanghai",
  maxPerHour: 20,
  telegramChatId: "",
  webhookUrl: "",
  webhookSecret: "",
};

export type MonitorStats = {
  total: number;
  unread: number;
  today: number;
  suppressed: number;
  pendingAi: number;
  pendingNotify: number;
  lastHitAt: string | null;
  /** 最近 7 天每天的命中数（旧 → 新） */
  daily: number[];
};

export type TaskView = {
  id: number;
  provider: string;
  providerLabel: string;
  query: string;
  intervalSec: number;
  nextRunAt: string;
  lastRunAt: string | null;
  lastStatus: string | null;
  lastError: string | null;
  lastFetched: number;
  lastNew: number;
  lastHits: number;
  failStreak: number;
};

export type MonitorView = Omit<MonitorConfig, "notify"> & {
  id: number;
  ownerId: number | null;
  createdAt: string;
  updatedAt: string;
  ruleVersion: number;
  notify: MonitorNotify & { hasWebhookSecret: boolean };
  stats: MonitorStats;
  tasks: TaskView[];
};

export type HitState = "new" | "read" | "dismissed" | "suppressed";
export type HitAiStatus = "none" | "pending" | "relevant" | "irrelevant" | "failed" | "skipped";
export type HitNotifyStatus = "none" | "waiting" | "pending" | "sent" | "failed" | "skipped";

export type ItemBrief = {
  id: number;
  title: string;
  url: string;
  sourceId: string;
  sourceName: string;
  author: string | null;
  publishedAt: string | null;
  seenAt: string | null;
  imageUrl: string | null;
  category: string | null;
  kind: string | null;
  /** 标题里需要高亮的区间 */
  titleRanges: Range[];
  /** 摘要片段（围绕第一个命中截取）与高亮区间 */
  snippet: string;
  snippetRanges: Range[];
};

export type HitView = {
  id: number;
  monitorId: number;
  matchedAt: string;
  via: "stream" | "search" | "backfill" | "rematch";
  terms: string[];
  state: HitState;
  /** 同一事件被其他来源重复报道的条数（已折叠） */
  dupCount: number;
  ai: { status: HitAiStatus; score: number | null; reason: string | null };
  notify: { status: HitNotifyStatus; notifiedAt: string | null; error: string | null };
  item: ItemBrief;
};

export type RadarProviderInfo = {
  id: string;
  label: string;
  description: string;
  group: "news" | "community" | "code" | "video" | "external";
  available: boolean;
  reason: string | null;
  minIntervalSec: number;
  /** 公开站的个人空间能否使用 */
  personalAllowed: boolean;
};

export type PreviewSample = { matchedTerms: string[]; relevance: number; item: ItemBrief };

export type PreviewResult = {
  days: number;
  scanned: number;
  matched: number;
  /** 候选集被截断（时间窗内的内容超过扫描上限），实际命中可能更多 */
  truncated: boolean;
  /** 规则能否用全文索引缩小候选集 */
  usesIndex: boolean;
  elapsedMs: number;
  bySource: { sourceId: string; sourceName: string; count: number }[];
  byDay: { day: string; count: number }[];
  samples: PreviewSample[];
};

export type RadarOverview = {
  monitors: number;
  enabled: number;
  hitsToday: number;
  unread: number;
  failingTasks: number;
  tasks: number;
  pendingAi: number;
  pendingNotify: number;
  index: { pending: number; items: number; ready: boolean };
  aiReady: boolean;
  telegramReady: boolean;
  scheduler: { running: boolean; inFlight: number; concurrency: number };
};

export type RadarSourceInfo = {
  id: string;
  name: string;
  kind: string;
  profile: "freebie" | "generic";
  enabled: boolean;
  intervalSec: number;
  lastRunAt: string | null;
  lastStatus: string | null;
  lastError: string | null;
  items: number;
  builtIn: boolean;
  search: boolean;
};
