/**
 * 前后端共用的类型与口径。界面、内部接口、开放接口都以这里为准。
 */

/* ------------------------------------------------------------------ *
 * 平台与信息源
 * ------------------------------------------------------------------ */

export type Platform =
  | "news"
  | "weibo"
  | "wechat"
  | "douyin"
  | "xhs"
  | "kuaishou"
  | "channels"
  | "toutiao"
  | "selfmedia"
  | "paper"
  | "app"
  | "video"
  | "review"
  | "complaint"
  | "qa"
  | "web"
  | "forum"
  | "other";

export const PLATFORM_LABEL: Record<Platform, string> = {
  news: "新闻",
  weibo: "微博",
  wechat: "公众号",
  douyin: "抖音",
  xhs: "小红书",
  kuaishou: "快手",
  /** 微信视频号 */
  channels: "视频号",
  /** 今日头条、头条号、西瓜视频 */
  toutiao: "今日头条",
  /** 百家号、搜狐号、网易号、企鹅号、大风号、大鱼号等自媒体平台 */
  selfmedia: "自媒体号",
  /** 报纸电子版（数字报）：人民日报、经济日报、西藏日报等 */
  paper: "数字报",
  /** 新闻客户端 */
  app: "客户端",
  video: "视频",
  /** OTA、地图上的游客点评（携程等），带游客打分 */
  review: "点评",
  /** 消费者投诉平台（黑猫投诉等） */
  complaint: "投诉",
  /** 知乎等问答平台、人民网领导留言板等问政平台 */
  qa: "问答",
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
export type SourceType = "so360" | "deepseek" | "bili" | "weibo" | "local" | "api" | "rss" | "html" | "json" | "paper" | "weibo_user" | "douyin_user" | "kuaishou_user";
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
  paper: { label: "数字报（报纸电子版）", mode: "feed", description: "按日期逐版读取报纸电子版（人民日报、经济日报等），可补采历史日期，原文链接可核验" },
  weibo_user: { label: "微博账号", mode: "feed", description: "按账号读取官方媒体、政务微博的发文（可按关键词和日期补采历史），需要微博 Cookie" },
  douyin_user: { label: "抖音账号", mode: "feed", description: "按账号主页读取官方媒体抖音历史视频（由本机采集器按时间窗滚动补采），需要本机采集器已登录抖音" },
  kuaishou_user: { label: "快手账号", mode: "feed", description: "按账号主页读取官方媒体快手历史视频（由本机采集器按时间窗滚动补采），需要本机采集器已登录快手" },
};

/** 界面上怎么称呼一个信息源：「接口推送」「手动补录」虽然类型是 local，但不是本机采集器。 */
export function sourceKindText(s: { type: SourceType; config: Record<string, unknown>; intervalHours: number }): { type: string; mode: string } {
  if (s.type === "local") {
    if (s.config.site === "push") return { type: "接口推送", mode: "外部系统推送进来" };
    if (s.config.site === "manual") return { type: "手动补录", mode: "在后台手动录入" };
    if (s.config.site === "import") return { type: "数据导入", mode: "导入 Excel / CSV" };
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
  /** AI 研判角色（可选）：替换默认的「文旅项目舆情分析员」，留空用默认。只换这一句，研判要求和输出格式不变 */
  aiRole: string;
  /** AI 研判补充提示词（可选）：本项目特有的口径，例如某个词在本项目里指什么、哪类内容算不相关、打分怎么把握。与通用要求冲突时以它为准 */
  aiPrompt: string;
  enabled: boolean;
};

/** 研判提示词的默认角色（项目没填「研判角色」时用） */
export const DEFAULT_AI_ROLE = "你是文旅项目（景区、度假区、文旅企业等）的舆情分析员。";
export const AI_ROLE_MAX = 200;
export const AI_PROMPT_MAX = 1000;

/** 研判角色、补充提示词的整理方式（服务端保存、前端判断「有没有改」共用）：角色压成一行；提示词统一换行、去掉行尾空白和多余空行 */
export function cleanAiRole(v: string): string {
  return v.replace(/\s+/g, " ").trim();
}
export function cleanAiPrompt(v: string): string {
  return v.replace(/\r\n?/g, "\n").replace(/[ \t\u3000]+$/gm, "").replace(/\n{3,}/g, "\n\n").trim();
}

/** 项目设置里「AI 研判口径」的辅助数据：实际发给模型的系统提示词，以及按新口径重新研判各时间段要处理的条数 */
export type AiPromptPreview = { system: string; examples: number };
export type ReanalyzeEstimate = {
  windows: { days: number; count: number }[];
  /** 今天还能研判多少条（每日上限 − 今天已研判）；AI 没配好时为 null */
  remainingToday: number | null;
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

/**
 * 互动数据（采集时平台公开显示的数字）：views 阅读 / 曝光 / 播放量（各平台叫法不同，统一叫阅读量），
 * likes 点赞、comments 评论、shares 转发 / 分享、collects 收藏；平台没有的字段不填，统计时按 0 算。
 * rating 是点评的游客打分（1–5，携程等），不算互动量。
 */
export type Metrics = { likes?: number; comments?: number; shares?: number; views?: number; collects?: number; rating?: number };

/** 统一口径后的传播数据（见 tibet/metrics.ts）：没有的按 0 */
export type Spread = {
  /** 阅读量（阅读 / 曝光 / 播放） */
  reads: number;
  likes: number;
  comments: number;
  shares: number;
  collects: number;
  /** 互动量 = 转发 + 评论 + 收藏（+ 点赞，默认计入，可在「西藏专项设置」里改） */
  interactions: number;
  /** 全网转载：其它网站上标题相同的报道条数（新闻、数字报的「转载量」） */
  reprints: number;
};

/** 内容的地市、发布媒体、体裁等标注（入库时自动标注，可人工修改） */
export type ItemTags = {
  /** 主要归属地市；「全域」= 说的是西藏整体或涉及多个地市；null = 没提到西藏地名 */
  region: RegionTag | null;
  /** 提到的全部地市 */
  regions: Region[];
  /** 发布媒体（官方媒体库里匹配到的），例如「人民日报」 */
  media: string | null;
  mediaLevel: MediaLevel | null;
  genre: Genre | null;
  /** 版面 / 栏目（数字报：「01版：要闻」） */
  section: string | null;
  /** 命中的风险子类（关键词库「风险主题词」「风险补充词」） */
  riskTags: string[];
  /** 是否重磅稿件（人工标注优先，否则按规则判断） */
  heavy: boolean;
  /** 人工改过的字段 */
  manual: ("region" | "media" | "genre" | "heavy")[];
};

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
  tags: ItemTags;
  spread: Spread;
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
  /** 舆情等级（负面按传播数据分 Ⅰ–Ⅳ 级，正面为「正面典型」，中性和待研判为 null） */
  level: OpinionLevel | null;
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
  /** 地市（「全域」= 说西藏整体的） */
  region?: RegionTag;
  /** 发布媒体名称；"*" = 任一官方媒体 */
  media?: string;
  level?: OpinionLevel;
  heavy?: boolean;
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
    /** 舆情研判的主模型（配置名称） */
    aiModel: string | null;
    /** 主模型冷却中、正由备用模型研判时的说明 */
    aiDegraded: string | null;
    failingSources: { id: string; name: string; error: string | null }[];
    /** 本机采集器：最近一次联系、在线几台、一共登记了几台 */
    collector: { lastSeenAt: string | null; online: number; total: number };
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

/* ------------------------------------------------------------------ *
 * AI 模型：多套模型配置，按场景指定主模型与备用模型
 * ------------------------------------------------------------------ */

/** sentiment 舆情研判（批量打分，通常配便宜、快的模型）；report 简报与日报 / 周报 / 月报 / 专报撰写（没单独指定时跟随研判） */
export type AiScene = "sentiment" | "report";
export const AI_SCENES: AiScene[] = ["sentiment", "report"];
export const AI_SCENE_TEXT: Record<AiScene, string> = { sentiment: "舆情研判", report: "简报 / 报告撰写" };
export const AI_MAX_PROFILES = 20;
/** 每个场景最多排几套模型：1 个主模型 + 5 个备用 */
export const AI_MAX_CHAIN = 6;
/** 舆情研判最多同时发几批请求 */
export const AI_MAX_CONCURRENCY = 10;

/** 一套模型配置（接口只返回打码后的密钥） */
export type AiProfileView = {
  id: string;
  name: string;
  enabled: boolean;
  preset: string;
  baseUrl: string;
  model: string;
  hasApiKey: boolean;
  apiKeyMasked: string;
  jsonMode: boolean;
  extraBody: string;
  extraHeaders: string;
  temperature: number;
  timeoutSec: number;
  /** 地址、模型都填了且有密钥（本地模型可以不填密钥）；停用的也照样判断 */
  complete: boolean;
  /** 接口地址是 DeepSeek 官方的（密钥可以复用于联网搜索、正文兜底） */
  deepseek: boolean;
};

/** 一套模型的运行状态（内存里，重启清零）：连续失败几次、冷却到什么时候 */
export type AiProfileHealth = {
  id: string;
  failures: number;
  coolingUntil: string | null;
  lastError: string | null;
  lastErrorAt: string | null;
  lastOkAt: string | null;
};

export type AiSettingsView = {
  /** AI 总开关（研判、简报、报告都受它控制） */
  enabled: boolean;
  batchSize: number;
  /** 舆情研判同时发几批请求（1–10）；1 就是一批回来再发下一批 */
  concurrency: number;
  dailyLimit: number;
  usedToday: number;
  /** 舆情研判至少有一套可用的模型，且总开关打开 */
  ready: boolean;
  profiles: AiProfileView[];
  /** 各场景排好的模型 id，第一个是主模型、后面按顺序是备用；report 为空表示跟随舆情研判 */
  scenes: Record<AiScene, string[]>;
  health: AiProfileHealth[];
  /** 有可以复用的 DeepSeek 密钥（联网搜索、正文兜底） */
  hasDeepseekKey: boolean;
};

/** 新增、修改、复制、删除模型配置后的返回：最新设置，涉及的模型 id，删除时从哪些场景里移除了它 */
export type AiProfileMutation = { ai: AiSettingsView; profileId: string | null; removedFrom: AiScene[] };

export type AiTestResult = { ok: boolean; model: string; ms: number; reply: string; profileName: string };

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

/** sentiment 舆情研判、brief 简报与报告撰写、test 测试连接按 Token 计费；search 联网搜索、fetch 正文兜底（DeepSeek）按次计费 */
export type AiUsagePurpose = "sentiment" | "brief" | "test" | "search" | "fetch";
export const AI_PURPOSE_TEXT: Record<AiUsagePurpose, string> = {
  sentiment: "舆情研判",
  brief: "简报 / 报告撰写",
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

/**
 * 一台本机采集器（每台运行采集器的电脑一条）：负责的平台、心跳（新版每 10 分钟一次）、各平台的登录状态、运行状态。
 * legacy = 旧版脚本（没有本机编号，负责全部平台，没有心跳时只在每轮开始取任务时联系一次）。
 */
export type CollectorView = {
  id: string;
  legacy: boolean;
  name: string;
  /** windows / mac / linux（旧版脚本不报） */
  os: string;
  version: string;
  /** app = 桌面版，cli = 命令行脚本 */
  kind: string;
  ip: string;
  /** 用的哪个接入密钥（名称） */
  keyName: string | null;
  /** 负责的平台；null = 全部（旧版脚本） */
  sites: CollectorSite[] | null;
  siteStatus: Record<string, CollectorSiteStatus>;
  heartbeatAt: string | null;
  intervalMinutes: number | null;
  /** 最近一次联系（取任务、心跳、推送，取最晚的） */
  lastSeenAt: string;
  firstSeenAt: string;
  online: boolean;
  /** 多久没联系算离线（分钟） */
  offlineAfterMinutes: number;
  running: boolean;
  paused: boolean;
  nextRunAt: string | null;
  intervalHours: number | null;
};

/** 下载安装包要用的 Node.js 运行环境：第一次下载时由服务器从镜像站下载并校验，之后缓存 */
export type CollectorRuntimeState = {
  status: "idle" | "preparing" | "ready" | "failed";
  /** 正在做什么（下载 Windows 版运行环境…） */
  step: string | null;
  /** 0–100；不知道总大小时为 null */
  percent: number | null;
  error: string | null;
  /** Node.js 版本，例如 v22.24.0 */
  version: string | null;
};

export type CollectorPackageOs = "windows" | "mac";

/** 「本机采集器」页：登记的采集器、平台分工、让别的电脑连得上的网络信息、安装包准备情况 */
export type CollectorOverview = {
  collectors: CollectorView[];
  /** 启用了的采集器平台（信息源里没停用的） */
  enabledSites: CollectorSite[];
  /** 同一个平台有几台在线的采集器都在采（会重复采集） */
  overlaps: { site: CollectorSite; names: string[] }[];
  /** 启用了、但没有在线采集器负责的平台 */
  uncovered: CollectorSite[];
  network: {
    host: string;
    port: number;
    /** 只监听 127.0.0.1 / localhost 时为 false：别的电脑连不上 */
    lanReachable: boolean;
    /** 在 Docker 容器里（端口映射由 docker-compose 决定，下面的地址是容器内的） */
    docker: boolean;
    /** 这台服务器的局域网地址（http://192.168.1.10:8788） */
    lanUrls: string[];
  };
  runtime: CollectorRuntimeState;
  /** 舆情系统版本：采集器版本比它旧时提示更新 */
  version: string;
};

export type AlertsResponse = {
  rules: AlertRules;
  open: AlertView[];
  /** 最近 7 天恢复了的 */
  recent: AlertView[];
  /** 勾选了「系统预警」的启用渠道 */
  channels: { id: number; name: string }[];
};

/* ------------------------------------------------------------------ *
 * 西藏文旅专项：地市、官方媒体、体裁、舆情等级、专报
 * ------------------------------------------------------------------ */

/** 西藏七地市 */
export const REGIONS = ["拉萨", "日喀则", "昌都", "林芝", "山南", "那曲", "阿里"] as const;
export type Region = (typeof REGIONS)[number];
export const REGION_FULL: Record<Region, string> = { 拉萨: "拉萨市", 日喀则: "日喀则市", 昌都: "昌都市", 林芝: "林芝市", 山南: "山南市", 那曲: "那曲市", 阿里: "阿里地区" };
/** 地市标签：七地市或「全域」（说的是西藏整体，或同时涉及多个地市） */
export type RegionTag = Region | "全域";
export const REGION_TAGS: RegionTag[] = [...REGIONS, "全域"];

export function isRegion(v: unknown): v is Region {
  return typeof v === "string" && (REGIONS as readonly string[]).includes(v);
}
export function isRegionTag(v: unknown): v is RegionTag {
  return v === "全域" || isRegion(v);
}

/** 体裁 */
export const GENRES = ["消息", "通讯", "评论", "访谈", "图片", "图文", "短视频", "直播", "专题"] as const;
export type Genre = (typeof GENRES)[number];
export function isGenre(v: unknown): v is Genre {
  return typeof v === "string" && (GENRES as readonly string[]).includes(v);
}

/** central 中央媒体；regional 区内媒体（西藏日报、西藏广播电视台……）；gov 政务新媒体（西藏发布、西藏文旅……）；other 其他媒体 */
export type MediaLevel = "central" | "regional" | "gov" | "other";
export const MEDIA_LEVEL_TEXT: Record<MediaLevel, string> = { central: "中央媒体", regional: "区内媒体", gov: "政务新媒体", other: "其他媒体" };
export function isMediaLevel(v: unknown): v is MediaLevel {
  return v === "central" || v === "regional" || v === "gov" || v === "other";
}

/** 官方媒体的平台账号。微博填 uid、抖音填 sec_uid、快手填 eid 才能按账号补采历史；其它平台按账号名识别 */
export type MediaAccount = { platform: Platform; name: string; uid?: string };

/**
 * 从微博 uid 或主页链接里取出 uid：weibo.com/u/123…、weibo.com/123…（也认博文链接里的作者）、
 * m.weibo.cn/u/123…、m.weibo.cn/profile/123…、weibo.com/p/100505123…。
 * 个性域名（weibo.com/rmrb）、博文详情（m.weibo.cn/status/…）和别的网址里看不出 uid，返回空串；不是网址的取其中的数字。
 */
export function weiboUidOf(text: string): string {
  const t = String(text ?? "").trim();
  if (/^(?:https?:)?\/\/|^www\.|weibo\.(?:com|cn)\//i.test(t)) return /weibo\.(?:com|cn)\/(?:u\/|profile\/|p\/100505)?(\d{5,20})(?:[/?#]|$)/i.exec(t)?.[1] ?? "";
  return t.replace(/\D/g, "").slice(0, 20);
}

/**
 * 从抖音 sec_uid 或主页链接里取出 sec_uid：
 * https://www.douyin.com/user/MS4wLjABAAAA... 或直接粘贴 MS4wLjABAAAA...
 */
export function douyinSecUidOf(text: string): string {
  const t = String(text ?? "").trim();
  if (!t) return "";
  if (/^(?:https?:)?\/\/|^www\.|douyin\.com\//i.test(t)) {
    return /douyin\.com\/user\/([A-Za-z0-9_-]{12,120})(?:[/?#]|$)/i.exec(t)?.[1] ?? "";
  }
  return /^MS4w[A-Za-z0-9_-]{8,116}$/.test(t) ? t : "";
}

/**
 * 从快手 eid 或主页链接里取出 eid：
 * https://www.kuaishou.com/profile/3xn6c2uptz65rsq 或直接粘贴 3xn6c2uptz65rsq
 */
export function kuaishouEidOf(text: string): string {
  const t = String(text ?? "").trim();
  if (!t) return "";
  if (/^(?:https?:)?\/\/|^www\.|kuaishou\.com\//i.test(t)) {
    return /kuaishou\.com\/profile\/([A-Za-z0-9_-]{8,40})(?:[/?#]|$)/i.exec(t)?.[1] ?? "";
  }
  return /^3x[a-z0-9]{10,24}$/i.test(t) ? t : "";
}

/**
 * 官方媒体库的一项：一家媒体（媒体集团）在各平台、各网站的名称。
 * aliases：不限平台的名称（网站名、来源名……），accounts：标明平台的账号，两者的名称都用来识别（作者或来源等于它、或以它开头即算这家媒体，
 * 不区分平台），设置页的账号表把两者合在一张表里，「不限平台」的行就是 aliases；domains：官网、客户端、数字报的域名。
 */
export type MediaEntry = { name: string; level: MediaLevel; aliases: string[]; domains: string[]; accounts: MediaAccount[]; enabled: boolean };

/**
 * 舆情等级（《舆情需求数据清单》）：
 *   l1 Ⅰ级·重大扩散型（特级）  单平台阅读超 10 万 / 转发超 5000 / 评论超 2000
 *   l2 Ⅱ级·区内突发负面（一级） 阅读 1–10 万 / 转发 500–5000 / 评论 200–2000
 *   l3 Ⅲ级·隐性潜在风险（二级） 低于一级阈值的负面
 *   l4 Ⅳ级·文旅服务诉求（常规） 只在投诉、点评等渠道，传播范围窄
 *   positive 正面典型（常态化梳理，传播数据不限）
 */
export type OpinionLevel = "l1" | "l2" | "l3" | "l4" | "positive";
export const OPINION_LEVELS: OpinionLevel[] = ["l1", "l2", "l3", "l4", "positive"];
export const OPINION_LEVEL_TEXT: Record<OpinionLevel, string> = {
  l1: "Ⅰ级·重大扩散",
  l2: "Ⅱ级·区内突发",
  l3: "Ⅲ级·潜在风险",
  l4: "Ⅳ级·服务诉求",
  positive: "正面典型",
};
export function isOpinionLevel(v: unknown): v is OpinionLevel {
  return typeof v === "string" && (OPINION_LEVELS as string[]).includes(v);
}

export type LevelThreshold = { reads: number; shares: number; comments: number };

export type TibetRules = {
  /** 互动量是否计入点赞（默认计入，与以往报告口径一致；关掉后互动量 = 转发 + 评论 + 收藏） */
  interactionsIncludeLikes: boolean;
  levels: {
    l1: LevelThreshold;
    l2: LevelThreshold;
    /** 这些平台上的负面且没达到一级阈值的，算Ⅳ级（文旅服务诉求） */
    routinePlatforms: Platform[];
  };
  /** 重磅稿件：官方媒体的头版 / 要闻版稿件，或传播数据达到其一 */
  heavy: { frontPage: boolean; reads: number; interactions: number; shares: number; reprints: number };
};

/** 报头与专报默认项 */
export type TibetReportSettings = {
  /** 编发单位，例如「西藏自治区文化和旅游厅」 */
  org: string;
  /** 监测部门，例如「文化融合发展处」 */
  dept: string;
  /** 报送范围 */
  recipients: string;
  /** 下一期的期号 */
  issueNext: Record<ReportKind, number>;
  /** 专题监测（日报、周报里的「冬游西藏」一节）：名称和关键词，名称为空则不出这一节 */
  topicName: string;
  topicWords: string[];
  /** 统计哪些项目（null = 全部项目） */
  projectIds: number[] | null;
  /** 定时生成：日报每天 hour 点生成前一天的；周报每周 weekday（1 = 周一）生成截至前一天的 7 天；月报每月 1 日生成上个月的 */
  schedule: { daily: boolean; weekly: boolean; monthly: boolean; hour: number; weekday: number };
};

export type TibetSettings = {
  rules: TibetRules;
  report: TibetReportSettings;
  media: MediaEntry[];
  /** 自定义的地市词（景区、乡镇、别称……），和内置地名一起用于判断地市 */
  regionTerms: Record<Region, string[]>;
};

/* ---------- 报告（日报 / 周报 / 月报 / 专报） ---------- */

export type ReportKind = "daily" | "weekly" | "monthly" | "special";
export const REPORT_KIND_TEXT: Record<ReportKind, string> = { daily: "日报", weekly: "周报", monthly: "月报", special: "专报" };

/** 报告里的一条舆情（表格行） */
export type ReportRow = {
  mentionId: number;
  itemId: number;
  title: string;
  url: string;
  platform: Platform;
  /** 发布媒体（官方媒体）或来源名称 / 账号 */
  source: string;
  media: string | null;
  author: string | null;
  publishedAt: string;
  region: RegionTag | null;
  regions: Region[];
  /** 表格里标题前的标签：地市、「全域」或风险子类（文化、安全……） */
  tag: string | null;
  label: SentimentLabel | "pending";
  level: OpinionLevel | null;
  genre: Genre | null;
  heavy: boolean;
  summary: string;
  spread: Spread;
};

export type ReportCounts = { total: number; positive: number; neutral: number; negative: number; pending: number };

export type ReportStat = { key: string; label: string; count: number; positive: number; negative: number };

export type ReportSection = { heading: string; body: string };

export type ReportParams = {
  /** 统计区间（北京时间，含首尾两天） */
  startDay: string;
  endDay: string;
  projectIds: number[] | null;
  /** 专报：只统计官方媒体（媒体名；空数组 = 全部官方媒体） */
  media?: string[];
  /** 专报：只统计这些平台（空 = 全部） */
  platforms?: Platform[];
  /** 专报主题（标题里「“官方媒体发布西藏文旅”相关舆情」那一句），例如「官方媒体发布西藏文旅」 */
  subject?: string;
  /** 只统计重磅稿件 */
  heavyOnly?: boolean;
  /** 每张表最多列几条 */
  topN?: number;
  /** 定时生成的 */
  scheduled?: boolean;
};

export type ReportContent = {
  kind: ReportKind;
  params: ReportParams;
  org: string;
  dept: string;
  recipients: string;
  issueNo: number;
  /** 印发日期（北京时间） */
  issueDay: string;
  /** 「2026年12月9日00:00:00~2026年12月9日23:59:59」「2026年11月30日至12月6日」 */
  rangeText: string;
  counts: ReportCounts;
  previous: ReportCounts | null;
  /** 高频报道媒体 / 渠道 TOP10 */
  topChannels: ReportStat[];
  platforms: ReportStat[];
  regions: ReportStat[];
  /** 专报：按发布媒体、按月 */
  media: ReportStat[];
  months: ReportStat[];
  negatives: ReportRow[];
  positives: ReportRow[];
  /** 没有负面的地市（日报表格里列「无本地新发文旅相关舆情信息」） */
  quietRegions: Region[];
  /** 政务舆情：官方发布的通知公告（周报） */
  notices: ReportRow[];
  topic: { name: string; total: number; negative: number; positive: number; rows: ReportRow[]; text: string } | null;
  /** 专报：全部稿件明细 */
  rows: ReportRow[];
  lead: string;
  /** 总体态势的几段话 */
  overview: string[];
  /** 重点舆情问题分析 */
  analysis: ReportSection[];
  /** 分区域负面热点（月报） */
  regionHotspots: { region: Region; points: string[] }[];
  /** 传播特征研判（月报） */
  features: string[];
  /** 风险研判：短期 / 中长期 / 总体判断（日报）；或高 / 中 / 一般风险（月报） */
  risks: ReportSection[];
  /** 总结与建议、工作建议 */
  suggestions: ReportSection[];
  writer: "ai" | "rule";
  aiError: string | null;
  /** 最近一次手工修改的时间；重新生成会清空（内容整份重写） */
  editedAt?: string | null;
};

/** 表格里的一条在手工修改时只能改舆情概要（标题、数字、原文链接来自系统，不能改） */
export type ReportRowEdit = { mentionId: number; summary: string };

/**
 * 手工修改报告（PUT /api/reports/:id），只传要改的字段：报告信息、各段文字；
 * 表格传要保留的条目（按传入顺序，没传的删掉），只能删条、改舆情概要，不能新增条目。
 */
export type ReportPatch = {
  title?: string;
  issueNo?: number;
  org?: string;
  recipients?: string;
  issueDay?: string;
  lead?: string;
  overview?: string[];
  analysis?: ReportSection[];
  risks?: ReportSection[];
  suggestions?: ReportSection[];
  features?: string[];
  regionHotspots?: { region: Region; points: string[] }[];
  topic?: { name: string; text: string; rows?: ReportRowEdit[] };
  negatives?: ReportRowEdit[];
  positives?: ReportRowEdit[];
  notices?: ReportRowEdit[];
};

export type ReportView = {
  id: number;
  kind: ReportKind;
  title: string;
  issueNo: number;
  startDay: string;
  endDay: string;
  status: BriefStatus;
  error: string | null;
  createdAt: string;
  finishedAt: string | null;
  aiModel: string | null;
  params: ReportParams;
  /** 手工修改过的时间（没改过为 null） */
  editedAt: string | null;
  content: ReportContent | null;
};

export type ReportSummary = Omit<ReportView, "content"> & { counts: ReportCounts | null };

/* ---------- 关键词库 ---------- */

/**
 * 关键词库的类别角色：
 *   subject 主体名称词、scenic 景区线路词、region 区域词 —— 西藏的实体，命中即收录；
 *   combo 主体组合词（规则串）—— 命中即收录；
 *   topic 业务、业态、日常监测词 —— 和区域词组合（区域词 && 主题词）；
 *   risk 风险词 —— 和区域词组合，并给内容打风险子类标签；
 *   exclude 排除词与消歧规则。
 */
export type KeywordRole = "subject" | "scenic" | "region" | "combo" | "topic" | "risk" | "exclude";
export const KEYWORD_ROLE_TEXT: Record<KeywordRole, string> = {
  subject: "主体词（命中即收录）",
  scenic: "景区线路词（命中即收录）",
  region: "区域词（与主题词、风险词组合）",
  combo: "组合规则（命中即收录）",
  topic: "主题词（与区域词组合）",
  risk: "风险词（与区域词组合，打风险标签）",
  exclude: "排除规则",
};

export type KeywordTerm = {
  term: string;
  /** 子类 / 组别，例如「市场秩序」「5A景区及创建名单」 */
  group: string;
  note: string;
  /** 所在地市（景区线路词、区域词）：用于判断地市 */
  region: Region | null;
  /** 风险优先级（最高 / 高 / 中 / 内部专用） */
  priority: string;
};

export type KeywordCategory = { id: string; name: string; role: KeywordRole; enabled: boolean; terms: KeywordTerm[] };

export type KeywordLibrary = { name: string; importedAt: string | null; updatedAt: string | null; categories: KeywordCategory[] };
