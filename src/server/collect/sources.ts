/**
 * 信息源管理：内置源、自定义源的增删改查，以及「某个项目实际用哪些源」。
 *
 * 作用范围：
 *   public  公共源，对所有项目生效（项目可以单独关闭）——360 新闻、DeepSeek、B 站、微博、抖音、小红书、黑猫投诉、携程点评；
 *   project 专属源，只对勾选了它的项目生效——比如「四川主流媒体」只给四川的景区用。
 */
import { all, get, getSetting, nowIso, parseJson, run, setSetting } from "../db.ts";
import { encryptSecret, decryptSecret, randomToken } from "../lib/crypto.ts";
import { deepseekKeyFromAi, getCookieHeader } from "../settings.ts";
import { JSON_FIELDS } from "./extract.ts";
import { cleanPaperBase } from "./paper.ts";
import { getTibetSettings } from "../tibet/settings.ts";
import { collectorSeenForSite } from "./collectors.ts";
import {
  isPlatform,
  isSourceType,
  SOURCE_TYPES,
  type Platform,
  type SourceInput,
  type SourceScope,
  type SourceType,
  type SourceView,
  defaultCollectorOptions,
  isCollectorSite,
  douyinSecUidOf,
  kuaishouEidOf,
  weiboUidOf,
  type CollectorOptions,
} from "../../shared/types.ts";

export type SourceRow = {
  id: string;
  name: string;
  type: SourceType;
  platform: Platform;
  scope: SourceScope;
  config: Record<string, unknown>;
  builtin: boolean;
  enabled: boolean;
  fetchContent: boolean;
  intervalHours: number;
  nextRunAt: string | null;
  lastRunAt: string | null;
  lastStatus: string | null;
  lastError: string | null;
  lastCount: number;
  failStreak: number;
};

type DbSource = {
  id: string;
  name: string;
  type: string;
  platform: string;
  scope: string;
  config: string;
  builtin: number;
  enabled: number;
  fetch_content: number;
  interval_hours: number;
  next_run_at: string | null;
  last_run_at: string | null;
  last_status: string | null;
  last_error: string | null;
  last_count: number;
  fail_streak: number;
};

function toRow(r: DbSource): SourceRow {
  return {
    id: r.id,
    name: r.name,
    type: isSourceType(r.type) ? r.type : "rss",
    platform: isPlatform(r.platform) ? r.platform : "other",
    scope: r.scope === "public" ? "public" : "project",
    config: parseJson<Record<string, unknown>>(r.config, {}),
    builtin: r.builtin === 1,
    enabled: r.enabled === 1,
    fetchContent: r.fetch_content === 1,
    intervalHours: r.interval_hours,
    nextRunAt: r.next_run_at,
    lastRunAt: r.last_run_at,
    lastStatus: r.last_status,
    lastError: r.last_error,
    lastCount: r.last_count,
    failStreak: r.fail_streak,
  };
}

/* ------------------------------------------------------------------ *
 * 内置源与示例
 * ------------------------------------------------------------------ */

type Seed = SourceInput & { id: string; builtin: boolean };

const SEEDS: Seed[] = [
  { id: "so360", name: "360 新闻", type: "so360", platform: "news", scope: "public", config: {}, enabled: true, fetchContent: true, intervalHours: 5, builtin: true },
  { id: "deepseek", name: "DeepSeek 联网搜索", type: "deepseek", platform: "news", scope: "public", config: { days: 3, needContent: true }, enabled: true, fetchContent: false, intervalHours: 5, builtin: true },
  { id: "bili", name: "B 站视频", type: "bili", platform: "video", scope: "public", config: {}, enabled: true, fetchContent: false, intervalHours: 5, builtin: true },
  { id: "weibo", name: "微博", type: "weibo", platform: "weibo", scope: "public", config: {}, enabled: true, fetchContent: false, intervalHours: 5, builtin: true },
  { id: "douyin", name: "抖音", type: "local", platform: "douyin", scope: "public", config: { site: "douyin" }, enabled: true, fetchContent: false, intervalHours: 5, builtin: true },
  { id: "xhs", name: "小红书", type: "local", platform: "xhs", scope: "public", config: { site: "xhs" }, enabled: true, fetchContent: false, intervalHours: 5, builtin: true },
  // 黑猫投诉：要登录微博才能搜，详情页服务器也打不开，正文就用搜索结果里的摘要
  { id: "heimao", name: "黑猫投诉", type: "local", platform: "complaint", scope: "public", config: { site: "heimao" }, enabled: true, fetchContent: false, intervalHours: 5, builtin: true },
  // 携程点评：按项目设置里填的携程景点页读取游客点评，不按关键词
  { id: "ctrip", name: "携程点评", type: "local", platform: "review", scope: "public", config: { site: "ctrip" }, enabled: true, fetchContent: false, intervalHours: 5, builtin: true },
  // 采购的数据服务、自家其他系统通过开放接口 POST /open/v1/ingest 推送进来的内容
  { id: "push", name: "接口推送", type: "local", platform: "other", scope: "public", config: { site: "push" }, enabled: true, fetchContent: true, intervalHours: 5, builtin: true },
  // 后台「补录舆情」手动录入的内容
  { id: "manual", name: "手动补录", type: "local", platform: "other", scope: "public", config: { site: "manual" }, enabled: true, fetchContent: false, intervalHours: 5, builtin: true },
  // 「导入数据」：采购的舆情系统（识微、清博等）导出的 Excel / CSV
  { id: "import", name: "数据导入", type: "local", platform: "other", scope: "public", config: { site: "import" }, enabled: true, fetchContent: false, intervalHours: 5, builtin: true },
];

/**
 * 本机采集器的采集方式（存在源的配置里，随采集任务下发）。site 不传时按配置里的 site。
 * 抖音、小红书用排序、时间范围、热门评论；黑猫投诉只用时间范围；携程点评用时间范围和「只要中差评」。
 */
export function cleanCollectorOptions(input: Record<string, unknown>, site: unknown = input.site): CollectorOptions {
  const def = defaultCollectorOptions(site);
  const within = Number(input.within ?? def.within);
  const okWithin = within === 0 || within === 1 || within === 7 || within === 180 ? within : def.within;
  if (site === "heimao") return { sort: "latest", within: okWithin, comments: 0 };
  if (site === "ctrip") return { sort: "latest", within: okWithin, comments: 0, lowOnly: input.lowOnly === undefined ? def.lowOnly === true : input.lowOnly === true };
  const comments = Math.round(Number(input.comments ?? def.comments));
  return {
    sort: input.sort === "general" ? "general" : "latest",
    within: okWithin,
    comments: Number.isFinite(comments) ? Math.min(Math.max(comments, 0), 20) : 0,
  };
}

/** 由本机采集器采集的源（抖音、小红书、黑猫投诉、携程点评）；同为 local 类型的「接口推送」「手动补录」不算 */
export function isCollectorSource(s: Pick<SourceRow, "type" | "config">): boolean {
  return s.type === "local" && isCollectorSite(s.config.site);
}

/**
 * 按项目里填的页面采集的源（携程点评）：页面本身就是这个项目的，内容不按关键词、排除词匹配，直接收进发起采集的项目；
 * 其它项目照常按关键词匹配（点评里提到了别的景区，那个景区也会收到）。
 */
export function isPageSource(s: Pick<SourceRow, "type" | "config">): boolean {
  return s.type === "local" && s.config.site === "ctrip";
}

/** 首次启动时放一个专属源示例，演示「按域名站内搜索」；可以随意修改或删除。 */
const EXAMPLES: Seed[] = [
  {
    id: "sichuan-media",
    name: "四川主流媒体",
    type: "so360",
    platform: "news",
    scope: "project",
    config: { sites: ["scol.com.cn", "newssc.org", "thecover.cn", "sc.people.com.cn", "sc.cnr.cn", "wlt.sc.gov.cn"] },
    enabled: true,
    fetchContent: true,
    intervalHours: 5,
    builtin: false,
  },
];

/**
 * 西藏文旅专项：人民日报、经济日报电子版（逐版读取，只留写到西藏的稿件，可补采历史），官方媒体微博账号。
 * 老系统升级时也加上（只加一次，之后可以随意停用或删除）。
 */
const TIBET_SEEDS: Seed[] = [
  {
    id: "paper-rmrb",
    name: "人民日报（数字报）",
    type: "paper",
    platform: "paper",
    scope: "public",
    config: { baseUrl: "http://paper.people.com.cn/rmrb/pc/", paperName: "人民日报", tibetOnly: true },
    enabled: true,
    fetchContent: false,
    intervalHours: 6,
    builtin: false,
  },
  {
    id: "paper-jjrb",
    name: "经济日报（数字报）",
    type: "paper",
    platform: "paper",
    scope: "public",
    config: { baseUrl: "http://paper.ce.cn/pc/", paperName: "经济日报", tibetOnly: true },
    enabled: true,
    fetchContent: false,
    intervalHours: 6,
    builtin: false,
  },
  {
    id: "weibo-media",
    name: "官方媒体微博账号",
    type: "weibo_user",
    platform: "weibo",
    scope: "public",
    config: { fromMedia: true, accounts: [], keywords: ["西藏"], days: 3 },
    enabled: true,
    fetchContent: false,
    intervalHours: 6,
    builtin: false,
  },
  {
    id: "douyin-media",
    name: "官方媒体抖音账号",
    type: "douyin_user",
    platform: "douyin",
    scope: "public",
    config: { fromMedia: true, accounts: [] },
    enabled: true,
    fetchContent: false,
    intervalHours: 12,
    builtin: false,
  },
  {
    id: "kuaishou-media",
    name: "官方媒体快手账号",
    type: "kuaishou_user",
    platform: "kuaishou",
    scope: "public",
    config: { fromMedia: true, accounts: [] },
    enabled: true,
    fetchContent: false,
    intervalHours: 12,
    builtin: false,
  },
];

function insertSeed(s: Seed): void {
  const now = nowIso();
  run(
    `INSERT OR IGNORE INTO sources (id, name, type, platform, scope, config, builtin, enabled, fetch_content, interval_hours, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    s.id, s.name, s.type, s.platform, s.scope, JSON.stringify(s.config), s.builtin ? 1 : 0, s.enabled ? 1 : 0, s.fetchContent ? 1 : 0, s.intervalHours, now, now,
  );
}

export function seedSources(): void {
  // 老系统停用了抖音和小红书（不用本机采集器）时，后来加的采集器平台（黑猫投诉、携程点评）也默认停用，免得一升级就报「采集器离线」
  const old = all<{ enabled: number }>("SELECT enabled FROM sources WHERE id IN ('douyin', 'xhs')");
  const collectorOff = old.length === 2 && old.every((r) => r.enabled === 0);
  for (const s of SEEDS) insertSeed(collectorOff && s.type === "local" && isCollectorSite(s.config.site) ? { ...s, enabled: false } : s);
  if (!getSetting<boolean>("seeded_examples", false)) {
    for (const s of EXAMPLES) insertSeed(s);
    setSetting("seeded_examples", true);
  }
  if (!getSetting<boolean>("seeded_tibet", false)) {
    for (const s of TIBET_SEEDS) insertSeed(s);
    setSetting("seeded_tibet", true);
  }
  if (!getSetting<boolean>("seeded_douyin_media", false)) {
    const dy = TIBET_SEEDS.find((s) => s.id === "douyin-media");
    if (dy) insertSeed(dy);
    setSetting("seeded_douyin_media", true);
  }
  if (!getSetting<boolean>("seeded_kuaishou_media", false)) {
    const ks = TIBET_SEEDS.find((s) => s.id === "kuaishou-media");
    if (ks) insertSeed(ks);
    setSetting("seeded_kuaishou_media", true);
  }
}

/* ------------------------------------------------------------------ *
 * 查询
 * ------------------------------------------------------------------ */

export function listSources(): SourceRow[] {
  return all<DbSource>("SELECT * FROM sources ORDER BY builtin DESC, scope DESC, created_at, id").map(toRow);
}

export function getSource(id: string): SourceRow | null {
  const r = get<DbSource>("SELECT * FROM sources WHERE id = ?", id);
  return r ? toRow(r) : null;
}

export type ProjectSourcePrefs = { sourceIds: string[]; excludedSourceIds: string[] };

export function sourceApplies(source: SourceRow, project: ProjectSourcePrefs): boolean {
  if (!source.enabled) return false;
  return source.scope === "public" ? !project.excludedSourceIds.includes(source.id) : project.sourceIds.includes(source.id);
}

/** 项目实际生效的信息源（已启用 + 范围匹配）。 */
export function effectiveSources(project: ProjectSourcePrefs, sources: SourceRow[] = listSources()): SourceRow[] {
  return sources.filter((s) => sourceApplies(s, project));
}

export function sourceMode(type: SourceType): "search" | "feed" {
  return SOURCE_TYPES[type].mode;
}

/** 搜索型源要用的 DeepSeek 密钥：优先源里单独填的，其次 AI 设置里的 DeepSeek 密钥。 */
export function deepseekKeyFor(source: SourceRow): string {
  const enc = typeof source.config.apiKeyEnc === "string" ? source.config.apiKeyEnc : "";
  if (enc) {
    try {
      return decryptSecret(enc);
    } catch {
      /* 落到 AI 设置 */
    }
  }
  return deepseekKeyFromAi();
}

/** 微博账号源有没有可读的账号：自己填的，或（勾选了时）官方媒体库里填了 uid 的 */
function weiboUserHasAccounts(source: SourceRow): boolean {
  const cfg = source.config as { accounts?: { uid?: string }[]; fromMedia?: boolean };
  if ((cfg.accounts ?? []).some((a) => a.uid)) return true;
  if (cfg.fromMedia === false) return false;
  return getTibetSettings().media.some((m) => m.enabled && m.accounts.some((a) => a.platform === "weibo" && a.uid));
}

/** 抖音账号源有没有可读的账号：自己填的，或（勾选了时）官方媒体库里填了 sec_uid 的 */
function douyinUserHasAccounts(source: SourceRow): boolean {
  const cfg = source.config as { accounts?: { uid?: string }[]; fromMedia?: boolean };
  if ((cfg.accounts ?? []).some((a) => a.uid)) return true;
  if (cfg.fromMedia === false) return false;
  return getTibetSettings().media.some((m) => m.enabled && m.accounts.some((a) => a.platform === "douyin" && a.uid));
}

/** 快手账号源有没有可读的账号：自己填的，或（勾选了时）官方媒体库里填了 eid 的 */
function kuaishouUserHasAccounts(source: SourceRow): boolean {
  const cfg = source.config as { accounts?: { uid?: string }[]; fromMedia?: boolean };
  if ((cfg.accounts ?? []).some((a) => a.uid)) return true;
  if (cfg.fromMedia === false) return false;
  return getTibetSettings().media.some((m) => m.enabled && m.accounts.some((a) => a.platform === "kuaishou" && a.uid));
}

/** 源当前能不能用（缺 Cookie、缺密钥、本机采集器没连上等），用于界面提示与跳过采集。 */
export function sourceAvailability(source: SourceRow): { available: boolean; reason: string | null } {
  if ((source.type === "weibo" || source.type === "weibo_user") && !getCookieHeader("weibo")) return { available: false, reason: "未配置微博 Cookie" };
  if (source.type === "weibo_user" && !weiboUserHasAccounts(source)) return { available: false, reason: "还没有微博账号 uid（在西藏专项设置 → 官方媒体里填）" };
  if (source.type === "douyin_user" && !douyinUserHasAccounts(source)) return { available: false, reason: "还没有抖音账号 sec_uid（在西藏专项设置 → 官方媒体里填）" };
  if (source.type === "kuaishou_user" && !kuaishouUserHasAccounts(source)) return { available: false, reason: "还没有快手账号 eid（在西藏专项设置 → 官方媒体里填）" };
  if (source.type === "deepseek" && !deepseekKeyFor(source)) return { available: false, reason: "未配置 DeepSeek 密钥" };
  // 负责这个平台的采集器（任何一台）24 小时内联系过才算能用
  if (isCollectorSource(source) && !collectorSeenForSite(String(source.config.site), 24 * 3_600_000)) return { available: false, reason: "本机采集器 24 小时内没有连接" };
  return { available: true, reason: null };
}

/* ------------------------------------------------------------------ *
 * 配置校验与密钥打码
 * ------------------------------------------------------------------ */

const MASK = "••••••";
const SECRET_HEADER_RE = /(auth|token|key|secret|cookie|sign|password)/i;

export function cleanDomains(input: unknown): string[] {
  const arr = Array.isArray(input) ? input : typeof input === "string" ? input.split(/[\s,，、;；]+/) : [];
  const out: string[] = [];
  for (const raw of arr) {
    const d = String(raw ?? "").trim().toLowerCase().replace(/^https?:\/\//, "").replace(/[/?#].*$/, "").replace(/^www\./, "");
    if (!d) continue;
    if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(d)) throw new Error(`域名「${d}」格式不对，例如 scol.com.cn`);
    if (!out.includes(d)) out.push(d);
  }
  if (out.length > 30) throw new Error("一个信息源最多 30 个域名");
  return out;
}

function str(v: unknown, max = 2000): string {
  return typeof v === "string" ? v.trim().slice(0, max) : "";
}

function headersOf(v: unknown): Record<string, string> {
  if (!v || typeof v !== "object" || Array.isArray(v)) return {};
  const out: Record<string, string> = {};
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    const name = k.trim().toLowerCase();
    if (name && typeof val === "string") out[name] = val.slice(0, 4096);
  }
  return out;
}

function fieldMapOf(v: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!v || typeof v !== "object") return out;
  for (const key of JSON_FIELDS) {
    const val = str((v as Record<string, unknown>)[key], 200);
    if (val) out[key] = val;
  }
  return out;
}

const HTML_KEYS = ["itemSelector", "titleSelector", "linkSelector", "summarySelector", "timeSelector", "timeAttr", "authorSelector", "siteSelector", "imageSelector"] as const;

/** 按类型清洗配置；prev 用于保留未修改的打码字段（密钥、敏感请求头）。 */
export function cleanSourceConfig(type: SourceType, input: Record<string, unknown>, prev: Record<string, unknown> = {}): Record<string, unknown> {
  switch (type) {
    case "so360": {
      const pages = Math.round(Number(input.pages ?? 0));
      return { sites: cleanDomains(input.sites), ...(pages >= 1 && pages <= 3 ? { pages } : {}) };
    }
    case "deepseek": {
      const out: Record<string, unknown> = {
        sites: cleanDomains(input.sites),
        days: Math.min(Math.max(Math.round(Number(input.days ?? 3)) || 0, 0), 30),
        needContent: input.needContent !== false,
      };
      const key = str(input.apiKey, 400);
      if (key && key !== MASK) out.apiKeyEnc = encryptSecret(key);
      else if (key === MASK && typeof prev.apiKeyEnc === "string") out.apiKeyEnc = prev.apiKeyEnc;
      return out;
    }
    case "bili":
    case "weibo":
      return {};
    case "paper": {
      const paperName = str(input.paperName, 30);
      if (!paperName) throw new Error("请填写报纸名称，例如「人民日报」");
      return { baseUrl: cleanPaperBase(str(input.baseUrl, 300)), paperName, tibetOnly: input.tibetOnly !== false };
    }
    case "weibo_user": {
      // uid 也可以填主页链接；同一个 uid 只留一个；填了名称没填 uid 的报出来（以前悄悄丢掉）；没填名称的用 uid 当名称
      const accounts: { uid: string; name: string }[] = [];
      for (const a of Array.isArray(input.accounts) ? input.accounts : []) {
        if (!a || typeof a !== "object") continue;
        const o = a as Record<string, unknown>;
        const name = str(o.name, 40);
        const uid = weiboUidOf(typeof o.uid === "number" ? String(o.uid) : str(o.uid, 300));
        if (!uid) {
          if (name) throw new Error(`微博账号「${name}」还没填 uid：账号主页地址 weibo.com/u/ 后面那串数字，也可以直接粘贴主页链接`);
          continue;
        }
        const same = accounts.find((x) => x.uid === uid);
        if (same) {
          if (name && same.name === same.uid) same.name = name;
          continue;
        }
        accounts.push({ uid, name: name || uid });
      }
      if (accounts.length > 100) throw new Error(`其它微博账号最多 100 个（现在 ${accounts.length} 个）`);
      const keywords = (Array.isArray(input.keywords) ? input.keywords : typeof input.keywords === "string" ? input.keywords.split(/[\n,，、]/) : [])
        .map((k) => String(k).trim().slice(0, 30))
        .filter(Boolean)
        .slice(0, 20);
      const days = Math.min(Math.max(Math.round(Number(input.days ?? 3)) || 3, 1), 30);
      if (!accounts.length && input.fromMedia === false) throw new Error("请至少填写一个微博账号（uid），或勾选「读取官方媒体库里的微博账号」");
      return { fromMedia: input.fromMedia !== false, accounts, keywords: [...new Set(keywords)], days };
    }
    case "douyin_user": {
      const accounts: { uid: string; name: string }[] = [];
      for (const a of Array.isArray(input.accounts) ? input.accounts : []) {
        if (!a || typeof a !== "object") continue;
        const o = a as Record<string, unknown>;
        const name = str(o.name, 40);
        const uid = douyinSecUidOf(str(o.uid, 300));
        if (!uid) {
          if (name) throw new Error(`抖音账号「${name}」还没填 sec_uid：主页地址 douyin.com/user/ 后面 MS4w 开头那串字符，也可以直接粘贴主页链接`);
          continue;
        }
        const same = accounts.find((x) => x.uid === uid);
        if (same) {
          if (name && same.name === same.uid) same.name = name;
          continue;
        }
        accounts.push({ uid, name: name || uid });
      }
      if (accounts.length > 100) throw new Error(`其它抖音账号最多 100 个（现在 ${accounts.length} 个）`);
      const keywords = (Array.isArray(input.keywords) ? input.keywords : typeof input.keywords === "string" ? input.keywords.split(/[\n,，、]/) : [])
        .map((k) => String(k).trim().slice(0, 30))
        .filter(Boolean)
        .slice(0, 30);
      if (!accounts.length && input.fromMedia === false) throw new Error("请至少填写一个抖音账号（sec_uid），或勾选「读取官方媒体库里的抖音账号」");
      return { fromMedia: input.fromMedia !== false, accounts, ...(keywords.length ? { keywords: [...new Set(keywords)] } : {}) };
    }
    case "kuaishou_user": {
      const accounts: { uid: string; name: string }[] = [];
      for (const a of Array.isArray(input.accounts) ? input.accounts : []) {
        if (!a || typeof a !== "object") continue;
        const o = a as Record<string, unknown>;
        const name = str(o.name, 40);
        const uid = kuaishouEidOf(str(o.uid, 300));
        if (!uid) {
          if (name) throw new Error(`快手账号「${name}」还没填 eid：主页地址 kuaishou.com/profile/ 后面 3x 开头那串字符，也可以直接粘贴主页链接`);
          continue;
        }
        const same = accounts.find((x) => x.uid === uid);
        if (same) {
          if (name && same.name === same.uid) same.name = name;
          continue;
        }
        accounts.push({ uid, name: name || uid });
      }
      if (accounts.length > 100) throw new Error(`其它快手账号最多 100 个（现在 ${accounts.length} 个）`);
      if (!accounts.length && input.fromMedia === false) throw new Error("请至少填写一个快手账号（eid），或勾选「读取官方媒体库里的快手账号」");
      return { fromMedia: input.fromMedia !== false, accounts };
    }
    case "local": {
      const site = isCollectorSite(input.site) || input.site === "push" || input.site === "manual" || input.site === "import" ? input.site : "douyin";
      if (!isCollectorSite(site)) return { site };
      return { site, ...cleanCollectorOptions(input, site) };
    }
    case "rss":
    case "html":
    case "json":
    case "api": {
      const url = str(input.url, 2000);
      if (!/^https?:\/\//i.test(url)) throw new Error("请填写 http(s) 开头的地址");
      if (type === "api" && !/\{\{\s*query(_raw|_json)?\s*\}\}/.test(url + str(input.body))) throw new Error("搜索接口的地址或请求体里要包含 {{query}}");
      const prevHeaders = headersOf(prev.headers);
      const headers = headersOf(input.headers);
      for (const [k, v] of Object.entries(headers)) if (v === MASK) headers[k] = prevHeaders[k] ?? "";
      const out: Record<string, unknown> = { url };
      if (Object.keys(headers).length) out.headers = headers;
      if (type === "rss") return out;
      const format = type === "api" ? (input.format === "html" || input.format === "rss" ? input.format : "json") : type;
      if (type === "api") out.format = format;
      if (type === "json" || type === "api") {
        if (input.method === "POST") out.method = "POST";
        const body = str(input.body, 4000);
        if (body) out.body = body;
      }
      if (format === "json") {
        const fieldMap = fieldMapOf(input.fieldMap);
        if (!fieldMap.title || !fieldMap.url) throw new Error("字段映射至少要填标题（title）和链接（url）");
        out.fieldMap = fieldMap;
        const listPath = str(input.listPath, 200);
        if (listPath) out.listPath = listPath;
      }
      if (format === "html") {
        for (const k of HTML_KEYS) {
          const v = str(input[k], 300);
          if (v) out[k] = v;
        }
        if (!out.itemSelector) throw new Error("请填写条目选择器，例如 ul.news-list > li");
      }
      return out;
    }
  }
}

/** 返回给界面的配置：去掉密文，敏感请求头打码。 */
export function publicConfig(config: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...config };
  if (typeof out.apiKeyEnc === "string") {
    delete out.apiKeyEnc;
    out.apiKey = MASK;
  }
  if (out.headers && typeof out.headers === "object") {
    const masked: Record<string, string> = {};
    for (const [k, v] of Object.entries(out.headers as Record<string, string>)) masked[k] = SECRET_HEADER_RE.test(k) && v ? MASK : v;
    out.headers = masked;
  }
  return out;
}

export function validateSourceInput(raw: Record<string, unknown>, prev?: SourceRow): SourceInput {
  const type = prev?.type ?? raw.type;
  if (!isSourceType(type)) throw new Error("信息源类型不支持");
  if (!prev && (type === "bili" || type === "weibo" || type === "local")) throw new Error("该类型是内置源，不能重复添加");
  const name = str(raw.name, 40) || prev?.name || "";
  if (!name) throw new Error("请填写信息源名称");
  const platform = isPlatform(raw.platform) ? raw.platform : prev?.platform ?? "news";
  const scope: SourceScope = raw.scope === "public" || raw.scope === "project" ? raw.scope : prev?.scope ?? "project";
  const hours = Number(raw.intervalHours ?? prev?.intervalHours ?? 5);
  const config = raw.config && typeof raw.config === "object" ? cleanSourceConfig(type, raw.config as Record<string, unknown>, prev?.config) : prev?.config ?? cleanSourceConfig(type, {});
  return {
    name,
    type,
    platform,
    scope,
    config,
    enabled: raw.enabled === undefined ? prev?.enabled ?? true : Boolean(raw.enabled),
    fetchContent: raw.fetchContent === undefined ? prev?.fetchContent ?? true : Boolean(raw.fetchContent),
    intervalHours: Number.isFinite(hours) ? Math.min(Math.max(hours, 1), 168) : 5,
  };
}

export function createSource(input: SourceInput): SourceRow {
  const id = `src-${randomToken(5).toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 6) || Date.now().toString(36)}`;
  const now = nowIso();
  run(
    `INSERT INTO sources (id, name, type, platform, scope, config, builtin, enabled, fetch_content, interval_hours, next_run_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?)`,
    id, input.name, input.type, input.platform, input.scope, JSON.stringify(input.config), input.enabled ? 1 : 0, input.fetchContent ? 1 : 0, input.intervalHours,
    sourceMode(input.type) === "feed" ? now : null, now, now,
  );
  return getSource(id)!;
}

export function updateSource(id: string, input: SourceInput): SourceRow {
  run(
    `UPDATE sources SET name = ?, platform = ?, scope = ?, config = ?, enabled = ?, fetch_content = ?, interval_hours = ?, updated_at = ? WHERE id = ?`,
    input.name, input.platform, input.scope, JSON.stringify(input.config), input.enabled ? 1 : 0, input.fetchContent ? 1 : 0, input.intervalHours, nowIso(), id,
  );
  return getSource(id)!;
}

export function deleteSource(id: string): void {
  const s = getSource(id);
  if (!s) return;
  if (s.builtin) throw new Error("内置信息源不能删除，可以停用");
  run("DELETE FROM sources WHERE id = ?", id);
}

export function recordSourceResult(id: string, status: "ok" | "failed", error: string | null, count: number): void {
  run(
    `UPDATE sources SET last_run_at = ?, last_status = ?, last_error = ?, last_count = ?,
       fail_streak = CASE WHEN ? = 'ok' THEN 0 ELSE fail_streak + 1 END WHERE id = ?`,
    nowIso(), status, error ? error.slice(0, 300) : null, count, status, id,
  );
}

export function toSourceView(s: SourceRow, extras: { projectCount: number; mentions7d: number }): SourceView {
  const availability = sourceAvailability(s);
  return {
    id: s.id,
    name: s.name,
    type: s.type,
    mode: sourceMode(s.type),
    platform: s.platform,
    scope: s.scope,
    config: publicConfig(s.config),
    builtin: s.builtin,
    enabled: s.enabled,
    fetchContent: s.fetchContent,
    intervalHours: s.intervalHours,
    available: availability.available,
    unavailableReason: availability.reason,
    nextRunAt: s.nextRunAt,
    lastRunAt: s.lastRunAt,
    lastStatus: s.lastStatus,
    lastError: s.lastError,
    lastCount: s.lastCount,
    failStreak: s.failStreak,
    projectCount: extras.projectCount,
    mentions7d: extras.mentions7d,
  };
}
