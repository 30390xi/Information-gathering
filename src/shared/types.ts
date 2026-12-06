/**
 * 前后端共用的类型与口径。界面、内部接口、开放接口都以这里为准。
 */

/* ------------------------------------------------------------------ *
 * 平台与信息源
 * ------------------------------------------------------------------ */

export type Platform = "news" | "weibo" | "wechat" | "douyin" | "xhs" | "video" | "review" | "complaint" | "web" | "forum" | "other";

export const PLATFORM_LABEL: Record<Platform, string> = {
  news: "新闻",
  weibo: "微博",
  wechat: "公众号",
  douyin: "抖音",
  xhs: "小红书",
  video: "视频",
  /** OTA、地图上的游客点评（携程等），带游客打分 */
  review: "点评",
  /** 消费者投诉平台（黑猫投诉等） */
  complaint: "投诉",
  web: "网页",
  forum: "论坛",
  other: "其他",
};

export const PLATFORMS = Object.keys(PLATFORM_LABEL) as Platform[];

export function isPlatform(v: unknown): v is Platform {
  return typeof v === "string" && v in PLATFORM_LABEL;
}

/**
 * 信息源类型：
 *  - 搜索型（mode=search）：拿项目的搜索词去搜，跟随项目的采集周期；
 *  - 订阅型（mode=feed）：定时抓栏目页 / RSS / 接口的最新内容，再用项目关键词匹配。
 */
export type SourceType = "so360" | "deepseek" | "bili" | "weibo" | "local" | "api" | "rss" | "html" | "json";
export type SourceMode = "search" | "feed";

export const SOURCE_TYPES: Record<SourceType, { label: string; mode: SourceMode; description: string }> = {
  so360: { label: "360 新闻搜索", mode: "search", description: "按搜索词搜 360 新闻，可限定媒体域名（site:）" },
  deepseek: { label: "DeepSeek 联网搜索", mode: "search", description: "DeepSeek Search API，复用 AI 设置里的 DeepSeek 密钥，可限定域名" },
  bili: { label: "B 站视频", mode: "search", description: "B 站视频关键词搜索，免登录" },
  weibo: { label: "微博", mode: "search", description: "微博关键词搜索，需要在设置里粘贴微博登录 Cookie" },
  local: { label: "本机采集器", mode: "search", description: "抖音、小红书、携程点评、黑猫投诉等需要登录或有验证的平台，由本机浏览器采集后回传" },
  api: { label: "自定义搜索接口", mode: "search", description: "站内搜索页或采购的数据接口，地址里用 {{query}} 代表搜索词" },
  rss: { label: "RSS 订阅", mode: "feed", description: "定时抓取 RSS / Atom，用项目关键词匹配" },
  html: { label: "网页栏目", mode: "feed", description: "定时抓取栏目列表页（CSS 选择器），用项目关键词匹配" },
  json: { label: "JSON 列表接口", mode: "feed", description: "定时请求返回列表的接口，用项目关键词匹配" },
};

/** 界面上怎么称呼一个信息源：「接口推送」「手动补录」虽然类型是 local，但不是本机采集器。 */
export function sourceKindText(s: { type: SourceType; config: Record<string, unknown>; intervalHours: number }): { type: string; mode: string } {
  if (s.type === "local") {
    if (s.config.site === "push") return { type: "接口推送", mode: "外部系统推送进来" };
    if (s.config.site === "manual") return { type: "手动补录", mode: "在后台手动录入" };
    return { type: "本机采集器", mode: s.config.site === "ctrip" ? "按项目里的景点页读取点评" : "采集器采集后回传" };
  }
  return { type: SOURCE_TYPES[s.type].label, mode: SOURCE_TYPES[s.type].mode === "search" ? "搜索型" : `订阅型，每 ${s.intervalHours} 小时` };
}

export function isSourceType(v: unknown): v is SourceType {
  return typeof v === "string" && v in SOURCE_TYPES;
}

/** public = 对所有项目生效（项目可单独关闭）；project = 只对勾选了它的项目生效 */
export type SourceScope = "public" | "project";

export type SourceView = {
  id: string;
  name: string;
  type: SourceType;
  mode: SourceMode;
  platform: Platform;
  scope: SourceScope;
  config: Record<string, unknown>;
  builtin: boolean;
  enabled: boolean;
  fetchContent: boolean;
  intervalHours: number;
  available: boolean;
  unavailableReason: string | null;
  nextRunAt: string | null;
  lastRunAt: string | null;
  lastStatus: string | null;
  lastError: string | null;
  lastCount: number;
  failStreak: number;
  /** 用到这个源的项目数 */
  projectCount: number;
  /** 近 7 天经它入库并命中项目的条数 */
  mentions7d: number;
};

export type SourceInput = {
  id?: string;
  name: string;
  type: SourceType;
  platform: Platform;
  scope: SourceScope;
  config: Record<string, unknown>;
  enabled: boolean;
  fetchContent: boolean;
  intervalHours: number;
};

/* ------------------------------------------------------------------ *
 * 情感与 AI 研判
 * ------------------------------------------------------------------ */

export type SentimentLabel = "positive" | "neutral" | "negative";

export const SENTIMENT_TEXT: Record<SentimentLabel, string> = { positive: "好评", neutral: "中评", negative: "差评" };

/** 1–5 分：4–5 好评，3 中评，1–2 差评 */
export function sentimentLabel(score: number | null | undefined): SentimentLabel | null {
  if (score === null || score === undefined || !Number.isFinite(score)) return null;
  if (score >= 4) return "positive";
  if (score <= 2) return "negative";
  return "neutral";
}

export const SCORE_TEXT: Record<number, string> = {
  5: "明显正面",
  4: "偏正面",
  3: "中性",
  2: "偏负面",
  1: "明显负面",
};

export const CATEGORIES = [
  "宣传推广",
  "新闻资讯",
  "游客体验",
  "攻略种草",
  "票务价格",
  "排队拥堵",
  "服务质量",
  "卫生环境",
  "安全事故",
  "交通出行",
  "设施设备",
  "管理秩序",
  "虚假宣传",
  "其他",
] as const;
export type Category = (typeof CATEGORIES)[number];

export type Risk = "none" | "low" | "medium" | "high";
export const RISK_LABEL: Record<Risk, string> = { none: "无风险", low: "低", medium: "中", high: "高" };

export type Publisher = "official" | "media" | "self_media" | "user" | "marketing" | "unknown";
export const PUBLISHER_LABEL: Record<Publisher, string> = {
  official: "官方",
  media: "媒体",
  self_media: "自媒体",
  user: "网友",
  marketing: "营销号",
  unknown: "未知",
};

export type AiStatus = "pending" | "done" | "failed" | "skipped";

/* ------------------------------------------------------------------ *
 * 项目
 * ------------------------------------------------------------------ */

export type ProjectInput = {
  name: string;
  /** 项目说明：景区全称、所在地、关注重点。AI 判断相关性与情感时会读 */
  description: string;
  /** 主体词：命中任一即可；一项里用 + 连接表示这些词要同时出现 */
  keywords: string[];
  /** 限定词（可选）：设置后还必须命中其中一项 */
  mustWords: string[];
  /** 排除词：命中任一项就不收录 */
  excludeWords: string[];
  /** 主动搜索用的搜索词；留空时由主体词生成 */
  searchQueries: string[];
  /** 勾选的专属源（scope = project） */
  sourceIds: string[];
  /** 在本项目关闭的公共源（scope = public） */
  excludedSourceIds: string[];
  /** 项目黑名单：这些作者 / 账号、网站的内容不收进本项目（内容照常入库） */
  blockedAuthors: string[];
  blockedDomains: string[];
  /** 点评页面（目前是携程景点页）：本机采集器打开这些页面按最新读取游客点评，不按关键词，直接收进本项目 */
  reviewPages: string[];
  intervalHours: number;
  aiEnabled: boolean;
  enabled: boolean;
};

export type DailyBucket = { day: string; positive: number; neutral: number; negative: number; pending: number };

/**
 * 作者 / 域名黑名单。作者和内容的作者、来源名称比较（* 代表任意几个字）；
 * 域名拦这个网站和全部子域名，可以带路径（example.com/abc）。
 */
export type Blocklist = { authors: string[]; domains: string[] };

/** 已收录的舆情里来自黑名单作者 / 网站的（清理前先看一眼） */
export type BlockedMatches = {
  count: number;
  samples: { id: number; title: string; url: string; projectName: string; who: string | null; by: string }[];
};

export type ProjectView = ProjectInput & {
  id: number;
  createdAt: string;
  updatedAt: string;
  nextRunAt: string | null;
  lastRunAt: string | null;
  lastStatus: string | null;
  lastError: string | null;
  running: boolean;
  /** 实际生效的搜索词（searchQueries 为空时由主体词生成） */
  effectiveQueries: string[];
  stats: {
    total: number;
    last24h: number;
    unread: number;
    pendingAi: number;
    /** 近 7 天各情感条数（只计相关的）；highRisk = 其中高风险条数 */
    week: { positive: number; neutral: number; negative: number; pending: number; highRisk: number };
    /** 最近一条差评（7 天内） */
    lastNegative: { id: number; title: string; publishedAt: string } | null;
    /** 近 14 天按天（旧 → 新） */
    daily: DailyBucket[];
  };
};

/* ------------------------------------------------------------------ *
 * 舆情条目
 * ------------------------------------------------------------------ */

/** 互动量；rating 是点评的游客打分（1–5，携程等），不算互动量 */
export type Metrics = { likes?: number; comments?: number; shares?: number; views?: number; collects?: number; rating?: number };

export type MentionItem = {
  id: number;
  title: string;
  url: string;
  summary: string;
  author: string | null;
  siteName: string | null;
  platform: Platform;
  sourceId: string;
  sourceName: string;
  publishedAt: string | null;
  firstSeenAt: string;
  imageUrl: string | null;
  metrics: Metrics;
  contentStatus: string;
};

export type MentionView = {
  id: number;
  projectId: number;
  projectName: string;
  matchedAt: string;
  updatedAt: string;
  /** page = 来自项目设置里的点评页面（携程景点页），不按关键词 */
  via: "search" | "feed" | "ingest" | "rematch" | "manual" | "page";
  query: string | null;
  terms: string[];
  state: "new" | "read";
  ai: {
    status: AiStatus;
    relevant: boolean | null;
    score: number | null;
    category: string | null;
    risk: Risk | null;
    publisher: Publisher | null;
    summary: string | null;
    reason: string | null;
    model: string | null;
    at: string | null;
    error: string | null;
  };
  manual: { score: number | null; relevant: boolean | null; note: string | null };
  /** 人工校正优先，其次 AI 结论 */
  effective: { score: number | null; label: SentimentLabel | null; relevant: boolean | null };
  /** 同一项目里标题相同的其他报道（转载）条数 */
  dupCount: number;
  /** 哪一轮采集带来的（规则补录等没有） */
  runId: number | null;
  /** 被人工删除的时间（回收站里的条目才有） */
  deletedAt: string | null;
  item: MentionItem;
};

/** 视频、笔记的热门评论（本机采集器打开详情页读到的，按点赞排序） */
export type ItemComment = { text: string; likes: number | null; author: string | null; ip: string | null };

/** 本机采集器负责的平台：都要在采集器那台电脑的浏览器里登录或过验证 */
export const COLLECTOR_SITES = ["douyin", "xhs", "ctrip", "heimao"] as const;
export type CollectorSite = (typeof COLLECTOR_SITES)[number];
export const COLLECTOR_SITE_LABEL: Record<CollectorSite, string> = { douyin: "抖音", xhs: "小红书", ctrip: "携程", heimao: "黑猫投诉" };

export function isCollectorSite(v: unknown): v is CollectorSite {
  return typeof v === "string" && (COLLECTOR_SITES as readonly string[]).includes(v);
}

/**
 * 本机采集器的采集方式（存在源的配置里，随任务下发，不用改采集器脚本）：
 *   抖音、小红书  排序、只要多少天内发布的、每条新内容带回几条热门评论（0 = 不抓）
 *   携程点评      只要多少天内的、是否只要中差评（lowOnly：3 分及以下）
 *   黑猫投诉      只要多少天内的
 */
export type CollectorOptions = { sort: "latest" | "general"; within: 0 | 1 | 7 | 180; comments: number; lowOnly?: boolean };
export const DEFAULT_COLLECTOR_OPTIONS: CollectorOptions = { sort: "latest", within: 7, comments: 0 };

/** 各平台的默认采集方式：投诉少而且时效长，默认看半年；携程默认只要中差评 */
export function defaultCollectorOptions(site: unknown): CollectorOptions {
  if (site === "ctrip") return { sort: "latest", within: 7, comments: 0, lowOnly: true };
  if (site === "heimao") return { sort: "latest", within: 180, comments: 0 };
  return DEFAULT_COLLECTOR_OPTIONS;
}
export const COLLECTOR_WITHIN_TEXT: Record<CollectorOptions["within"], string> = { 1: "24 小时内", 7: "一周内", 180: "半年内", 0: "不限" };

/** 原文里的一处关键词命中（UTF-16 下标，左闭右开）：主体词或限定词 */
export type TextHit = { start: number; end: number; kind: "keyword" | "must"; term: string };

export type MentionDetail = MentionView & {
  content: string;
  /** 热门评论（抖音、小红书，本机采集器开启「带回热门评论」后才有） */
  comments: ItemComment[];
  /** 标题、摘要、正文里命中项目主体词 / 限定词的位置，用于高亮（和匹配用同一套繁简、全半角、大小写规则） */
  highlights: { title: TextHit[]; summary: TextHit[]; content: TextHit[] };
};

export type MentionFilter = {
  days?: number;
  since?: string;
  until?: string;
  label?: SentimentLabel | "pending";
  platform?: Platform;
  sourceId?: string;
  risk?: Risk;
  relevance?: "relevant" | "irrelevant" | "all";
  /** deleted = 回收站 */
  state?: "new" | "read" | "deleted";
  q?: string;
  sort?: "published" | "matched" | "score";
  runId?: number;
  aiStatus?: AiStatus;
};

/** 内容库：所有采集到的原始内容（包括没有命中任何项目的） */
export type ItemView = MentionItem & {
  runId: number | null;
  /** 命中了哪些项目（不含已删除的命中） */
  projects: { id: number; name: string }[];
};

export type ItemFilter = {
  q?: string;
  sourceId?: string;
  platform?: Platform;
  days?: number;
  /** yes = 至少命中一个项目；none = 没有命中任何项目 */
  matched?: "yes" | "none";
  projectId?: number;
  runId?: number;
  contentStatus?: string;
};

export type MentionBatchAction = "read" | "unread" | "irrelevant" | "restoreAi" | "score" | "reanalyze" | "delete" | "restore";
export type ItemBatchAction = "delete" | "rematch" | "fetchContent";

export type Paged<T> = { items: T[]; total: number; page: number; pageSize: number };

export type ProjectStats = {
  days: number;
  total: number;
  relevant: number;
  irrelevant: number;
  labels: { positive: number; neutral: number; negative: number; pending: number };
  avgScore: number | null;
  daily: DailyBucket[];
  platforms: { platform: Platform; count: number; negative: number }[];
  sources: { sourceId: string; sourceName: string; count: number; negative: number }[];
  categories: { category: string; count: number; negative: number }[];
  risks: { high: number; medium: number };
};

export type OverviewResponse = {
  totals: { projects: number; enabled: number; last24h: number; negative24h: number; pendingAi: number; unread: number };
  projects: ProjectView[];
  latestNegative: MentionView[];
  health: {
    aiReady: boolean;
    aiModel: string | null;
    failingSources: { id: string; name: string; error: string | null }[];
    collector: { lastSeenAt: string | null };
    scheduler: boolean;
    /** 配置了微博 Cookie 时的账号状态（到期提醒） */
    weibo: WeiboAccountStatus | null;
    /** 还没恢复的系统预警 */
    alerts: AlertView[];
  };
};

/* ------------------------------------------------------------------ *
 * 展示模式（会议投屏、办公室副屏）
 * ------------------------------------------------------------------ */

/** 口碑波形可选的天数 */
export const DISPLAY_DAYS = [7, 14, 30] as const;
/** 自动刷新间隔（分钟） */
export const DISPLAY_REFRESH_MINUTES = [1, 2, 3, 5] as const;

export type DisplayProject = {
  id: number;
  name: string;
  running: boolean;
  lastRunAt: string | null;
  /** 近 N 天按天（北京时间、按发布时间，旧 → 新），最后一天是今天；只计相关的 */
  daily: DailyBucket[];
  /** 今天的高风险条数 */
  todayHighRisk: number;
  /** 近 7 天的差评与高风险条数（项目状态：有高风险 = 预警，有差评 = 关注，和总览一致） */
  week: { negative: number; highRisk: number };
};

export type DisplayResponse = {
  generatedAt: string;
  /** 服务启动时间。变了说明升级或重启过，常驻的展示页会整页刷新，换上新版本的页面 */
  startedAt: string;
  days: number;
  /** 北京时间今天（YYYY-MM-DD） */
  today: string;
  /** 启用中的项目（或指定的几个），按项目列表的顺序 */
  projects: DisplayProject[];
  /** 这些项目近 7 天的差评，转载已折叠，新的在前 */
  latestNegative: MentionView[];
};

/* ------------------------------------------------------------------ *
 * 采集记录、设置、开放接口密钥
 * ------------------------------------------------------------------ */

export type RunTask = {
  sourceId: string;
  sourceName: string;
  query: string | null;
  status: "ok" | "failed" | "skipped";
  fetched: number;
  inserted: number;
  matched: number;
  /** 被作者 / 域名黑名单拦下的条数（旧记录没有这个字段） */
  blocked?: number;
  error: string | null;
  ms: number;
};

export type RunView = {
  id: number;
  kind: "project" | "feed" | "ingest";
  projectId: number | null;
  projectName: string | null;
  sourceId: string | null;
  sourceName: string | null;
  trigger: string;
  startedAt: string;
  finishedAt: string | null;
  status: "running" | "ok" | "partial" | "failed";
  fetched: number;
  inserted: number;
  matched: number;
  error: string | null;
  tasks: RunTask[];
  /** 还能按批次查看命中的舆情 / 新入库的内容（升级到批次记录之前的采集为 false） */
  hasResults: boolean;
  hasItems: boolean;
};

/**
 * AI 预设。DeepSeek 不传 thinking 参数时默认开启思考模式（慢且贵），
 * 舆情打分不需要思考，所以默认关闭；其它服务商按「自定义」填写。
 */
export const AI_PRESETS: Record<string, { label: string; baseUrl: string; model: string; extraBody: string; jsonMode: boolean; hint: string }> = {
  deepseek: {
    label: "DeepSeek",
    baseUrl: "https://api.deepseek.com",
    model: "deepseek-flash",
    extraBody: '{"thinking":{"type":"disabled"}}',
    jsonMode: true,
    hint: "模型可选 deepseek-flash（便宜、快）或 deepseek-v4-pro；同一个密钥还能用于「DeepSeek 联网搜索」信息源",
  },
  custom: {
    label: "自定义（OpenAI 兼容）",
    baseUrl: "",
    model: "",
    extraBody: "",
    jsonMode: true,
    hint: "填写服务商提供的 OpenAI 兼容地址（通常以 /v1 结尾）和模型名，例如通义千问、智谱、Kimi、豆包或本地 Ollama",
  },
};

export type AiSettingsView = {
  enabled: boolean;
  preset: string;
  baseUrl: string;
  model: string;
  hasApiKey: boolean;
  apiKeyMasked: string;
  jsonMode: boolean;
  extraBody: string;
  temperature: number;
  timeoutSec: number;
  batchSize: number;
  dailyLimit: number;
  usedToday: number;
  ready: boolean;
};

export type CollectSettings = {
  /** 新建项目的默认采集间隔（小时） */
  defaultIntervalHours: number;
  /** 每个搜索词每个源取多少条 */
  resultsPerQuery: number;
  /** 正文抓取失败时用 DeepSeek Fetch API 兜底 */
  fetchFallback: boolean;
  /** 舆情数据保留天数，0 = 永久 */
  retentionDays: number;
};

export type ApiKeyView = {
  id: number;
  name: string;
  prefix: string;
  scopes: ("read" | "ingest")[];
  projectIds: number[] | null;
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
};

/* ------------------------------------------------------------------ *
 * 舆情简报（日报 / 周报）与推送
 * ------------------------------------------------------------------ */

export type BriefPeriod = "daily" | "weekly";
export const BRIEF_PERIOD_TEXT: Record<BriefPeriod, string> = { daily: "日报", weekly: "周报" };

/** all = 全部项目的汇总简报；project = 单个项目的简报 */
export type BriefScope = "all" | "project";
export type BriefStatus = "generating" | "ready" | "failed";
export type BriefTrigger = "manual" | "schedule" | "api";
export const BRIEF_TRIGGER_TEXT: Record<BriefTrigger, string> = { manual: "手动", schedule: "定时", api: "接口" };

export type BriefCounts = {
  /** 声量：相关舆情条数（不含判为不相关的和已删除的） */
  total: number;
  positive: number;
  neutral: number;
  negative: number;
  /** 还没有情感结论的（等待 AI 研判） */
  pending: number;
  highRisk: number;
  mediumRisk: number;
  avgScore: number | null;
};

/** 简报里引用的原文 */
export type BriefRef = {
  mentionId: number;
  projectId: number;
  projectName: string;
  title: string;
  url: string;
  source: string;
  platform: Platform;
  publishedAt: string;
};

export type BriefEvent = {
  title: string;
  projectName: string | null;
  summary: string;
  level: Exclude<Risk, "none">;
  suggestion: string;
  /** 涉及的负面内容条数（含转载） */
  count: number;
  refs: BriefRef[];
};

/** 高频槽点：差评按类别归类 */
export type BriefComplaint = {
  category: string;
  count: number;
  /** 上一期同类差评条数 */
  previous: number;
  /** 占本期差评的比例（0–1） */
  share: number;
  /** 游客具体在抱怨什么（AI 概括；规则生成时取一条典型内容的摘要） */
  points: string;
  refs: BriefRef[];
};

export type BriefProjectRow = { projectId: number; name: string; current: BriefCounts; previous: BriefCounts };

export type BriefContent = {
  /** 「前一日」「前一周」「前一日同时段」 */
  compareText: string;
  current: BriefCounts;
  previous: BriefCounts;
  /** 周报的每日分布（日报为空） */
  daily: DailyBucket[];
  platforms: { platform: Platform; count: number; negative: number }[];
  /** 汇总简报：各项目（景区）的声量与变化；项目简报为空 */
  projects: BriefProjectRow[];
  headline: string;
  overview: string;
  events: BriefEvent[];
  complaints: BriefComplaint[];
  suggestions: string[];
  /** ai = 大模型撰写；rule = 没配 AI 或调用失败时按规则生成 */
  writer: "ai" | "rule";
  aiError: string | null;
};

export type BriefPushResult = { channelId: number; channelName: string; ok: boolean; error: string | null; at: string };

export type BriefView = {
  id: number;
  scope: BriefScope;
  projectId: number | null;
  projectName: string | null;
  period: BriefPeriod;
  /** 统计的最后一天（北京时间 YYYY-MM-DD） */
  endDay: string;
  windowStart: string;
  windowEnd: string;
  /** 统计区间还没结束（例如「今天截至现在」） */
  partial: boolean;
  title: string;
  status: BriefStatus;
  trigger: BriefTrigger;
  createdAt: string;
  finishedAt: string | null;
  error: string | null;
  aiModel: string | null;
  pushLog: BriefPushResult[];
  content: BriefContent | null;
  markdown: string;
  /** 纯文本版：粘贴到微信、短信等不支持 Markdown 的地方 */
  text: string;
};

/** 简报列表的一行（不带全文） */
export type BriefSummary = Omit<BriefView, "content" | "markdown" | "text"> & { headline: string | null; current: BriefCounts | null; previous: BriefCounts | null };

export type BriefSchedule = {
  daily: { enabled: boolean; hour: number };
  /** weekday：1 = 周一 … 7 = 周日 */
  weekly: { enabled: boolean; weekday: number; hour: number };
  /** 定时生成全部项目的汇总简报 */
  overview: boolean;
  /** 定时为每个启用的项目各生成一份 */
  projects: boolean;
  /** 推送消息里「查看完整简报」的链接前缀，例如 http://10.0.0.8:8788；留空则不带链接 */
  siteUrl: string;
};

export type BriefChannelType = "wecom" | "dingtalk" | "feishu" | "webhook";
export const BRIEF_CHANNEL_TEXT: Record<BriefChannelType, string> = {
  wecom: "企业微信群机器人",
  dingtalk: "钉钉群机器人",
  feishu: "飞书群机器人",
  webhook: "自定义 Webhook",
};

/** 推哪些项目的简报：none 不推项目简报；all 全部项目；数组 = 指定项目 */
export type BriefProjectFilter = "none" | "all" | number[];

export type BriefChannelView = {
  id: number;
  name: string;
  type: BriefChannelType;
  urlMasked: string;
  hasSecret: boolean;
  enabled: boolean;
  periods: BriefPeriod[];
  /** 是否推送全部项目的汇总简报 */
  includeOverview: boolean;
  projects: BriefProjectFilter;
  /** 接收系统预警（Cookie 失效、信息源连续失败、采集器离线……） */
  alerts: boolean;
  lastAt: string | null;
  lastOk: boolean | null;
  lastError: string | null;
};

/* ------------------------------------------------------------------ *
 * AI 消耗与成本
 * ------------------------------------------------------------------ */

/** sentiment 舆情研判、brief 简报撰写、test 测试连接按 Token 计费；search 联网搜索、fetch 正文兜底（DeepSeek）按次计费 */
export type AiUsagePurpose = "sentiment" | "brief" | "test" | "search" | "fetch";
export const AI_PURPOSE_TEXT: Record<AiUsagePurpose, string> = {
  sentiment: "舆情研判",
  brief: "简报撰写",
  test: "测试连接",
  search: "联网搜索",
  fetch: "正文兜底",
};
export const TOOL_PURPOSES: AiUsagePurpose[] = ["search", "fetch"];

/**
 * 模型单价：元 / 百万 Token（空闲时段）。peakMultiplier = 高峰时段的倍数：
 * DeepSeek 工作日（周一至周五）北京时间 9:00–12:00、14:00–18:00 为高峰，价格是空闲时段的 2 倍；没有分时计价的服务商填 1。
 */
export type ModelPrice = { cacheHit: number; cacheMiss: number; output: number; peakMultiplier: number };

/** 内置参考单价：DeepSeek 官网价格页（2026-12 查阅），以官网为准；可以在设置页修改 */
export const BUILTIN_MODEL_PRICES: Record<string, ModelPrice> = {
  "deepseek-flash": { cacheHit: 0.02, cacheMiss: 1, output: 4, peakMultiplier: 2 },
  // 旧名字仍可调用，按 Flash 计价
  "deepseek-v4-flash": { cacheHit: 0.02, cacheMiss: 1, output: 4, peakMultiplier: 2 },
  "deepseek-v4-pro": { cacheHit: 0.15, cacheMiss: 4.5, output: 13.5, peakMultiplier: 2 },
};
/** DeepSeek Search / Fetch API：元 / 千次（只有返回了结果的成功调用计费，不分时段） */
export const BUILTIN_TOOL_PRICES = { search: 5, fetch: 5 };

export type AiPricing = {
  /** 生效的模型单价（内置 + 自定义，自定义优先） */
  models: Record<string, ModelPrice>;
  /** 哪些模型的单价是在设置页改过的 */
  custom: string[];
  search: number;
  fetch: number;
};

export type AiUsageBucket = {
  calls: number;
  failed: number;
  /** 研判的条数 */
  items: number;
  prompt: number;
  cacheHit: number;
  completion: number;
  /** 其中高峰时段的 Token（输入 + 输出） */
  peakTokens: number;
  /** 按次计费的成功调用（联网搜索、正文兜底） */
  billable: number;
  /** 预估费用（元）；没有单价的模型不计入 */
  cost: number;
};

export type AiUsageStats = {
  days: number;
  from: string;
  to: string;
  total: AiUsageBucket;
  today: AiUsageBucket;
  /** 每天一条（旧 → 新），没有用量的日子也在 */
  daily: (AiUsageBucket & { day: string })[];
  byPurpose: (AiUsageBucket & { purpose: AiUsagePurpose })[];
  /** 按 Token 计费的调用，按模型分 */
  byModel: (AiUsageBucket & { model: string; price: ModelPrice | null })[];
  /** 按统计期的日均费用估算 30 天 */
  monthly: number;
  /** 用到了但没有单价的模型（这部分费用没算进去） */
  missingPrice: string[];
  pricing: AiPricing;
};

/* ------------------------------------------------------------------ *
 * 平台账号（微博 Cookie）
 * ------------------------------------------------------------------ */

/** 最近一次检查微博 Cookie 的结果（设置页「测试连接」或采集时发现） */
export type WeiboCheck = {
  /** 能用来采集：搜索接口返回 ok=1 */
  ok: boolean;
  /** 是否登录了账号；false = 访客身份（访客暂时也能搜，但随时可能被限制）；null = 判断不了 */
  loggedIn: boolean | null;
  uid: string | null;
  nickname: string | null;
  /** 测试时搜索返回的条数 */
  searchCount: number | null;
  error: string | null;
  checkedAt: string;
  /** manual = 设置页测试；collect = 采集时发现 */
  via: "manual" | "collect";
};

export type WeiboAccountStatus = {
  configured: boolean;
  names: string[];
  /** 包含核心登录凭证 SUB */
  hasAuth: boolean;
  updatedAt: string | null;
  /** 登录时间（Cookie 里的 SSOLoginState） */
  loginAt: string | null;
  /** 预计到期时间（Cookie-Editor 导出里 SUB 的到期时间，或 Cookie 里的 ALF） */
  expiresAt: string | null;
  check: WeiboCheck | null;
};

export type CookieStatusView = { weibo: WeiboAccountStatus };

/* ------------------------------------------------------------------ *
 * 实时预警
 * ------------------------------------------------------------------ */

export type AlertKind = "weibo_invalid" | "weibo_expiring" | "source_failing" | "collector_offline" | "collector_site";
/** critical = 已经影响采集；warning = 需要留意（快到期、某个源在报错） */
export type AlertLevel = "critical" | "warning";

export type AlertRules = {
  /** 微博 Cookie 失效（测试或采集时发现）；expiringDays：到期前几天提醒，0 = 不提醒 */
  weibo: { enabled: boolean; expiringDays: number };
  /** 信息源连续失败达到 streak 次 */
  sources: { enabled: boolean; streak: number };
  /** 本机采集器超过 minutes 分钟没有心跳；sites：抖音、小红书登录失效或出现验证码也提醒 */
  collector: { enabled: boolean; minutes: number; sites: boolean };
  /** 恢复时也通知 */
  notifyRecovery: boolean;
  /** 问题一直没解决时，每隔几小时再提醒一次；0 = 只提醒一次 */
  repeatHours: number;
};

export type AlertView = {
  id: number;
  kind: AlertKind;
  /** 信息源 id、平台（douyin / xhs）等；整体性的问题为空 */
  target: string;
  level: AlertLevel;
  status: "open" | "resolved";
  title: string;
  detail: string;
  openedAt: string;
  lastNotifiedAt: string | null;
  notifyCount: number;
  resolvedAt: string | null;
  /** 去处理的后台页面（站内路径，例如 /settings/accounts） */
  path: string;
  /** 设置了系统访问地址时的完整链接（推送消息里用） */
  link: string | null;
  pushLog: BriefPushResult[];
};

export type CollectorSiteStatus = { ok: boolean; error: string | null; at: string };

/** 本机采集器的状态：取任务的时间、心跳（新版采集器每 10 分钟一次）、各平台的登录状态 */
export type CollectorStatus = {
  lastSeenAt: string | null;
  heartbeatAt: string | null;
  intervalMinutes: number | null;
  sites: Record<string, CollectorSiteStatus>;
};

export type AlertsResponse = {
  rules: AlertRules;
  open: AlertView[];
  /** 最近 7 天恢复了的 */
  recent: AlertView[];
  /** 勾选了「系统预警」的启用渠道 */
  channels: { id: number; name: string }[];
};
