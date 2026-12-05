/**
 * 网页里可改的设置（存在 settings 表，重启不丢）：AI 模型、采集参数、平台 Cookie。
 * 密钥与 Cookie 用 AES-GCM 加密保存，接口只返回打码后的样子。
 */
import { config } from "./config.ts";
import { get, getSetting, setSetting } from "./db.ts";
import { decryptSecret, encryptSecret, maskSecret } from "./lib/crypto.ts";
import {
  AI_PRESETS,
  BUILTIN_MODEL_PRICES,
  type CookieStatusView,
  type WeiboCheck,
  BUILTIN_TOOL_PRICES,
  type AiPricing,
  type AiSettingsView,
  type AlertRules,
  type BriefSchedule,
  type CollectSettings,
  type ModelPrice,
} from "../shared/types.ts";

/* ------------------------------------------------------------------ *
 * AI
 * ------------------------------------------------------------------ */

type StoredAi = {
  enabled: boolean;
  preset: string;
  baseUrl: string;
  model: string;
  apiKeyEnc: string;
  jsonMode: boolean;
  extraBody: string;
  temperature: number;
  timeoutSec: number;
  batchSize: number;
  dailyLimit: number;
};

export type AiSettings = Omit<StoredAi, "apiKeyEnc"> & { apiKey: string };

const deepseek = AI_PRESETS.deepseek!;

const DEFAULT_AI: StoredAi = {
  enabled: true,
  preset: "deepseek",
  baseUrl: deepseek.baseUrl,
  model: deepseek.model,
  apiKeyEnc: "",
  jsonMode: true,
  extraBody: deepseek.extraBody,
  temperature: 0,
  timeoutSec: 90,
  batchSize: 8,
  dailyLimit: 3000,
};

function clampNum(v: unknown, fallback: number, min: number, max: number): number {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(Math.max(n, min), max) : fallback;
}

function storedAi(): StoredAi {
  const raw = getSetting<Partial<StoredAi> | null>("ai", null);
  if (!raw) {
    // 首次启动：可用环境变量预填
    return {
      ...DEFAULT_AI,
      baseUrl: config.aiBaseUrl || DEFAULT_AI.baseUrl,
      model: config.aiModel || DEFAULT_AI.model,
      apiKeyEnc: config.aiApiKey ? encryptSecret(config.aiApiKey) : "",
      preset: config.aiBaseUrl && !/deepseek\.com/i.test(config.aiBaseUrl) ? "custom" : "deepseek",
      extraBody: config.aiBaseUrl && !/deepseek\.com/i.test(config.aiBaseUrl) ? "" : DEFAULT_AI.extraBody,
    };
  }
  return {
    enabled: raw.enabled !== false,
    preset: typeof raw.preset === "string" ? raw.preset : DEFAULT_AI.preset,
    baseUrl: typeof raw.baseUrl === "string" ? raw.baseUrl : DEFAULT_AI.baseUrl,
    model: typeof raw.model === "string" ? raw.model : DEFAULT_AI.model,
    apiKeyEnc: typeof raw.apiKeyEnc === "string" ? raw.apiKeyEnc : "",
    jsonMode: raw.jsonMode !== false,
    extraBody: typeof raw.extraBody === "string" ? raw.extraBody : "",
    temperature: clampNum(raw.temperature, DEFAULT_AI.temperature, 0, 2),
    timeoutSec: clampNum(raw.timeoutSec, DEFAULT_AI.timeoutSec, 10, 600),
    batchSize: Math.round(clampNum(raw.batchSize, DEFAULT_AI.batchSize, 1, 20)),
    dailyLimit: Math.round(clampNum(raw.dailyLimit, DEFAULT_AI.dailyLimit, 0, 1_000_000)),
  };
}

function decryptOrEmpty(enc: string): string {
  if (!enc) return "";
  try {
    return decryptSecret(enc);
  } catch {
    return "";
  }
}

export function getAiSettings(): AiSettings {
  const { apiKeyEnc, ...rest } = storedAi();
  return { ...rest, apiKey: decryptOrEmpty(apiKeyEnc) };
}

function isLocalBase(baseUrl: string): boolean {
  try {
    const host = new URL(baseUrl).hostname;
    return host === "localhost" || host === "127.0.0.1" || host.startsWith("192.168.") || host.startsWith("10.") || host.endsWith(".local");
  } catch {
    return false;
  }
}

/** 本地模型（Ollama 等）可以不填密钥 */
export function aiReady(s: AiSettings = getAiSettings()): boolean {
  return s.enabled && Boolean(s.baseUrl && s.model) && (Boolean(s.apiKey) || isLocalBase(s.baseUrl));
}

/** 额外请求参数：必须是 JSON 对象 */
export function parseExtraBody(text: string): Record<string, unknown> {
  const t = text.trim();
  if (!t) return {};
  const v = JSON.parse(t) as unknown;
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("额外请求参数必须是 JSON 对象");
  return v as Record<string, unknown>;
}

export function aiUsedToday(): number {
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  return get<{ n: number }>("SELECT COUNT(*) AS n FROM mentions WHERE ai_status = 'done' AND ai_at >= ?", start.toISOString())?.n ?? 0;
}

export function aiSettingsView(): AiSettingsView {
  const s = getAiSettings();
  const { apiKey, ...rest } = s;
  return { ...rest, hasApiKey: Boolean(apiKey), apiKeyMasked: maskSecret(apiKey), usedToday: aiUsedToday(), ready: aiReady(s) };
}

export type AiSettingsPatch = Partial<Omit<AiSettings, "apiKey">> & { apiKey?: string };

export function updateAiSettings(patch: AiSettingsPatch): AiSettingsView {
  const cur = storedAi();
  const next: StoredAi = { ...cur };
  if (patch.enabled !== undefined) next.enabled = Boolean(patch.enabled);
  if (typeof patch.preset === "string") next.preset = patch.preset in AI_PRESETS ? patch.preset : "custom";
  if (typeof patch.baseUrl === "string") {
    const url = patch.baseUrl.trim().replace(/\/+$/, "").replace(/\/chat\/completions$/, "");
    if (url && !/^https?:\/\//i.test(url)) throw new Error("接口地址必须以 http:// 或 https:// 开头");
    next.baseUrl = url;
  }
  if (typeof patch.model === "string") next.model = patch.model.trim();
  if (typeof patch.apiKey === "string" && patch.apiKey.trim()) next.apiKeyEnc = encryptSecret(patch.apiKey.trim());
  if (patch.apiKey === "") next.apiKeyEnc = "";
  if (patch.jsonMode !== undefined) next.jsonMode = Boolean(patch.jsonMode);
  if (typeof patch.extraBody === "string") {
    parseExtraBody(patch.extraBody);
    next.extraBody = patch.extraBody.trim();
  }
  if (patch.temperature !== undefined) next.temperature = clampNum(patch.temperature, cur.temperature, 0, 2);
  if (patch.timeoutSec !== undefined) next.timeoutSec = clampNum(patch.timeoutSec, cur.timeoutSec, 10, 600);
  if (patch.batchSize !== undefined) next.batchSize = Math.round(clampNum(patch.batchSize, cur.batchSize, 1, 20));
  if (patch.dailyLimit !== undefined) next.dailyLimit = Math.round(clampNum(patch.dailyLimit, cur.dailyLimit, 0, 1_000_000));
  setSetting("ai", next);
  return aiSettingsView();
}

/** AI 设置里用的是 DeepSeek 时，联网搜索与正文兜底可以复用这个密钥。 */
export function deepseekKeyFromAi(): string {
  const s = getAiSettings();
  try {
    return /(^|\.)deepseek\.com$/i.test(new URL(s.baseUrl).hostname) ? s.apiKey : "";
  } catch {
    return "";
  }
}

/* ------------------------------------------------------------------ *
 * AI 单价（估算费用用）：内置 DeepSeek 官网参考价，设置页可以改或补充其它模型
 * ------------------------------------------------------------------ */

type StoredPricing = { models?: Record<string, ModelPrice>; search?: number; fetch?: number };

function cleanPrice(v: unknown): ModelPrice | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  const num = (x: unknown) => {
    const n = Number(x);
    return Number.isFinite(n) && n >= 0 && n <= 100_000 ? Math.round(n * 10_000) / 10_000 : null;
  };
  const cacheMiss = num(o.cacheMiss);
  const output = num(o.output);
  if (cacheMiss === null || output === null) return null;
  const cacheHit = num(o.cacheHit) ?? cacheMiss;
  const mult = Number(o.peakMultiplier);
  return { cacheHit, cacheMiss, output, peakMultiplier: Number.isFinite(mult) && mult >= 1 && mult <= 10 ? mult : 1 };
}

/** 严格解析单价：没填返回 null，不是非负数字返回 "bad"（"abc"、null 被 JSON 转来的空值都不能当成 0） */
function priceNum(x: unknown): number | null | "bad" {
  if (x === undefined || x === null || (typeof x === "string" && !x.trim())) return null;
  const n = typeof x === "number" ? x : typeof x === "string" ? Number(x.trim()) : Number.NaN;
  return Number.isFinite(n) && n >= 0 && n <= 100_000 ? Math.round(n * 10_000) / 10_000 : "bad";
}

/** 校验设置页提交的单价：输入（未命中）、输出必填；缓存命中不填时按未命中算；高峰倍数 1–10，不填为 1 */
function parsePriceInput(name: string, v: unknown): ModelPrice {
  const o = v && typeof v === "object" ? (v as Record<string, unknown>) : {};
  const bad = new Error(`「${name}」的单价不对：输入、输出单价都要填非负数字（元 / 百万 Token）`);
  const cacheMiss = priceNum(o.cacheMiss);
  const output = priceNum(o.output);
  const cacheHit = priceNum(o.cacheHit);
  const mult = priceNum(o.peakMultiplier);
  if (cacheMiss === null || cacheMiss === "bad" || output === null || output === "bad" || cacheHit === "bad") throw bad;
  if (mult === "bad" || (mult !== null && (mult < 1 || mult > 10))) throw new Error(`「${name}」的高峰倍数要在 1–10 之间`);
  return { cacheHit: cacheHit ?? cacheMiss, cacheMiss, output, peakMultiplier: mult ?? 1 };
}

export function getAiPricing(): AiPricing {
  const raw = getSetting<StoredPricing>("ai_pricing", {});
  const custom: Record<string, ModelPrice> = {};
  for (const [name, v] of Object.entries(raw.models ?? {})) {
    const p = cleanPrice(v);
    if (p) custom[name.toLowerCase()] = p;
  }
  const tool = (v: unknown, fallback: number) => (Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : fallback);
  return {
    models: { ...BUILTIN_MODEL_PRICES, ...custom },
    custom: Object.keys(custom),
    search: tool(raw.search, BUILTIN_TOOL_PRICES.search),
    fetch: tool(raw.fetch, BUILTIN_TOOL_PRICES.fetch),
  };
}

/** 模型名不区分大小写；没有单价返回 null */
export function priceOf(model: string, pricing: AiPricing = getAiPricing()): ModelPrice | null {
  return pricing.models[model] ?? pricing.models[model.toLowerCase()] ?? null;
}

/**
 * 改单价：models 里给某个模型传对象是设置，传 null 是删掉自定义（内置模型恢复默认）。
 * search / fetch 是每千次的价格。
 */
export function updateAiPricing(patch: Record<string, unknown>): AiPricing {
  const raw = getSetting<StoredPricing>("ai_pricing", {});
  const models: Record<string, ModelPrice> = { ...(raw.models ?? {}) };
  if (patch.models && typeof patch.models === "object") {
    for (const [nameRaw, v] of Object.entries(patch.models as Record<string, unknown>)) {
      const name = nameRaw.trim().toLowerCase().slice(0, 80);
      if (!name) continue;
      if (v === null) {
        delete models[name];
        continue;
      }
      models[name] = parsePriceInput(nameRaw, v);
    }
  }
  const next: StoredPricing = { ...raw, models };
  for (const k of ["search", "fetch"] as const) {
    if (patch[k] === undefined) continue;
    const n = priceNum(patch[k]);
    if (n === null || n === "bad" || n > 10_000) throw new Error("联网搜索、正文兜底的单价要填非负数字（元 / 千次）");
    next[k] = n;
  }
  setSetting("ai_pricing", next);
  return getAiPricing();
}

/* ------------------------------------------------------------------ *
 * 采集
 * ------------------------------------------------------------------ */

export const DEFAULT_COLLECT: CollectSettings = {
  defaultIntervalHours: 5,
  resultsPerQuery: 20,
  fetchFallback: true,
  retentionDays: 0,
};

export function getCollectSettings(): CollectSettings {
  const raw = getSetting<Partial<CollectSettings>>("collect", {});
  return {
    defaultIntervalHours: clampNum(raw.defaultIntervalHours, DEFAULT_COLLECT.defaultIntervalHours, 1, 168),
    resultsPerQuery: Math.round(clampNum(raw.resultsPerQuery, DEFAULT_COLLECT.resultsPerQuery, 5, 50)),
    fetchFallback: raw.fetchFallback !== false,
    retentionDays: Math.round(clampNum(raw.retentionDays, DEFAULT_COLLECT.retentionDays, 0, 3650)),
  };
}

export function updateCollectSettings(patch: Partial<CollectSettings>): CollectSettings {
  const next = { ...getCollectSettings(), ...patch };
  setSetting("collect", next);
  return getCollectSettings();
}

/* ------------------------------------------------------------------ *
 * 舆情简报：定时生成（北京时间）
 * ------------------------------------------------------------------ */

/** 默认每天 8 点出前一天的汇总日报、周一 9 点出上周的周报；没配推送渠道时只生成不推送 */
export const DEFAULT_BRIEF_SCHEDULE: BriefSchedule = {
  daily: { enabled: true, hour: 8 },
  weekly: { enabled: true, weekday: 1, hour: 9 },
  overview: true,
  projects: false,
  siteUrl: "",
};

const intIn = (v: unknown, fallback: number, min: number, max: number) => Math.round(clampNum(v, fallback, min, max));

export function getBriefSchedule(): BriefSchedule {
  const raw = getSetting<Partial<BriefSchedule>>("brief", {});
  const d = DEFAULT_BRIEF_SCHEDULE;
  return {
    daily: { enabled: typeof raw.daily?.enabled === "boolean" ? raw.daily.enabled : d.daily.enabled, hour: intIn(raw.daily?.hour, d.daily.hour, 0, 23) },
    weekly: {
      enabled: typeof raw.weekly?.enabled === "boolean" ? raw.weekly.enabled : d.weekly.enabled,
      weekday: intIn(raw.weekly?.weekday, d.weekly.weekday, 1, 7),
      hour: intIn(raw.weekly?.hour, d.weekly.hour, 0, 23),
    },
    overview: typeof raw.overview === "boolean" ? raw.overview : d.overview,
    projects: typeof raw.projects === "boolean" ? raw.projects : d.projects,
    siteUrl: typeof raw.siteUrl === "string" ? raw.siteUrl : d.siteUrl,
  };
}

export function updateBriefSchedule(patch: Record<string, unknown>): BriefSchedule {
  const cur = getBriefSchedule();
  const next: BriefSchedule = { ...cur, daily: { ...cur.daily }, weekly: { ...cur.weekly } };
  const daily = patch.daily && typeof patch.daily === "object" ? (patch.daily as Record<string, unknown>) : null;
  if (daily) {
    if (daily.enabled !== undefined) next.daily.enabled = Boolean(daily.enabled);
    if (daily.hour !== undefined) next.daily.hour = intIn(daily.hour, cur.daily.hour, 0, 23);
  }
  const weekly = patch.weekly && typeof patch.weekly === "object" ? (patch.weekly as Record<string, unknown>) : null;
  if (weekly) {
    if (weekly.enabled !== undefined) next.weekly.enabled = Boolean(weekly.enabled);
    if (weekly.weekday !== undefined) next.weekly.weekday = intIn(weekly.weekday, cur.weekly.weekday, 1, 7);
    if (weekly.hour !== undefined) next.weekly.hour = intIn(weekly.hour, cur.weekly.hour, 0, 23);
  }
  if (patch.overview !== undefined) next.overview = Boolean(patch.overview);
  if (patch.projects !== undefined) next.projects = Boolean(patch.projects);
  if (typeof patch.siteUrl === "string") {
    const url = patch.siteUrl.trim().replace(/#.*$/, "").replace(/\/+$/, "");
    if (url && !/^https?:\/\/[^\s/]+/i.test(url)) throw new Error("系统访问地址要以 http:// 或 https:// 开头，例如 http://10.0.0.8:8788");
    next.siteUrl = url;
  }
  setSetting("brief", next);
  return getBriefSchedule();
}

/* ------------------------------------------------------------------ *
 * 实时预警规则
 * ------------------------------------------------------------------ */

export const DEFAULT_ALERT_RULES: AlertRules = {
  weibo: { enabled: true, expiringDays: 3 },
  sources: { enabled: true, streak: 3 },
  collector: { enabled: true, minutes: 30, sites: true },
  notifyRecovery: true,
  repeatHours: 24,
};

export function getAlertRules(): AlertRules {
  const raw = getSetting<Partial<AlertRules>>("alerts", {});
  const d = DEFAULT_ALERT_RULES;
  const bool = (v: unknown, f: boolean) => (typeof v === "boolean" ? v : f);
  return {
    weibo: { enabled: bool(raw.weibo?.enabled, d.weibo.enabled), expiringDays: intIn(raw.weibo?.expiringDays, d.weibo.expiringDays, 0, 30) },
    sources: { enabled: bool(raw.sources?.enabled, d.sources.enabled), streak: intIn(raw.sources?.streak, d.sources.streak, 1, 50) },
    collector: {
      enabled: bool(raw.collector?.enabled, d.collector.enabled),
      minutes: intIn(raw.collector?.minutes, d.collector.minutes, 10, 24 * 60),
      sites: bool(raw.collector?.sites, d.collector.sites),
    },
    notifyRecovery: bool(raw.notifyRecovery, d.notifyRecovery),
    repeatHours: intIn(raw.repeatHours, d.repeatHours, 0, 24 * 7),
  };
}

export function updateAlertRules(patch: Record<string, unknown>): AlertRules {
  const cur = getAlertRules();
  const part = (k: string) => (patch[k] && typeof patch[k] === "object" ? (patch[k] as Record<string, unknown>) : {});
  const w = part("weibo");
  const so = part("sources");
  const co = part("collector");
  const next: AlertRules = {
    weibo: { enabled: w.enabled === undefined ? cur.weibo.enabled : Boolean(w.enabled), expiringDays: w.expiringDays === undefined ? cur.weibo.expiringDays : intIn(w.expiringDays, cur.weibo.expiringDays, 0, 30) },
    sources: { enabled: so.enabled === undefined ? cur.sources.enabled : Boolean(so.enabled), streak: so.streak === undefined ? cur.sources.streak : intIn(so.streak, cur.sources.streak, 1, 50) },
    collector: {
      enabled: co.enabled === undefined ? cur.collector.enabled : Boolean(co.enabled),
      minutes: co.minutes === undefined ? cur.collector.minutes : intIn(co.minutes, cur.collector.minutes, 10, 24 * 60),
      sites: co.sites === undefined ? cur.collector.sites : Boolean(co.sites),
    },
    notifyRecovery: patch.notifyRecovery === undefined ? cur.notifyRecovery : Boolean(patch.notifyRecovery),
    repeatHours: patch.repeatHours === undefined ? cur.repeatHours : intIn(patch.repeatHours, cur.repeatHours, 0, 24 * 7),
  };
  setSetting("alerts", next);
  return getAlertRules();
}

/* ------------------------------------------------------------------ *
 * 平台 Cookie（目前只有微博走服务端；抖音、小红书由本机采集器自己登录）
 * ------------------------------------------------------------------ */

export type CookieSite = "weibo";
type StoredWeibo = {
  enc: string;
  names: string[];
  updatedAt: string;
  /** 保存时从 Cookie 里解析出的登录 / 到期时间（Cookie-Editor 导出的到期时间只在保存时拿得到） */
  loginAt?: string | null;
  expiresAt?: string | null;
  check?: WeiboCheck | null;
};
type StoredCookies = Partial<Record<CookieSite, StoredWeibo>>;

export type CookieStatus = CookieStatusView;

// SUB 是 HttpOnly 的核心登录凭证，单靠非 HttpOnly 的 SUBP（如 document.cookie 读出的）无法通过微博鉴权
const AUTH_HINT: Record<CookieSite, RegExp> = { weibo: /^SUB$/ };

/** Unix 秒（可能带「02_」之类的前缀）→ ISO；只认前后 3 年内的，避免把别的数字当成时间 */
function unixSecondsToIso(v: unknown, now = Date.now()): string | null {
  const raw = typeof v === "number" ? String(Math.floor(v)) : typeof v === "string" ? v : "";
  const digits = /(\d{10})/.exec(raw)?.[1];
  if (!digits) return null;
  const ms = Number(digits) * 1000;
  return Math.abs(ms - now) < 3 * 365 * 86_400_000 ? new Date(ms).toISOString() : null;
}

/**
 * 微博 Cookie 里的时间：SSOLoginState 是登录时间，ALF 是预计到期时间（都是 Unix 秒）；
 * Cookie-Editor 导出的 JSON 里 SUB 自带 expirationDate。两个到期时间都有时取更早的。
 */
export function weiboCookieDates(pairs: Map<string, string>, subExpiry: unknown = null): { loginAt: string | null; expiresAt: string | null } {
  const alf = unixSecondsToIso(pairs.get("ALF"));
  const sub = unixSecondsToIso(subExpiry);
  const expiresAt = alf && sub ? (alf < sub ? alf : sub) : alf ?? sub;
  return { loginAt: unixSecondsToIso(pairs.get("SSOLoginState")), expiresAt };
}

function parsePairs(header: string): Map<string, string> {
  const pairs = new Map<string, string>();
  for (const seg of header.split(";")) {
    const eq = seg.indexOf("=");
    if (eq <= 0) continue;
    const name = seg.slice(0, eq).trim();
    const value = seg.slice(eq + 1).trim().replace(/^"(.*)"$/, "$1");
    if (name && value) pairs.set(name, value);
  }
  return pairs;
}

/** 接受浏览器复制的 Cookie 请求头（可带「Cookie:」前缀），或 Cookie-Editor 导出的 JSON 数组 */
export function normalizeCookieInput(raw: string): { header: string; names: string[]; loginAt: string | null; expiresAt: string | null } {
  const text = raw.trim().replace(/^cookie\s*:\s*/i, "").trim();
  let pairs = new Map<string, string>();
  let subExpiry: unknown = null;
  if (text.startsWith("[")) {
    try {
      const arr = JSON.parse(text) as { name?: unknown; value?: unknown; expirationDate?: unknown }[];
      for (const c of arr) {
        if (typeof c?.name === "string" && typeof c.value === "string" && c.name && c.value) pairs.set(c.name, c.value);
        if (c?.name === "SUB") subExpiry = c.expirationDate ?? null;
      }
    } catch {
      /* 落到按分号解析 */
    }
  }
  if (!pairs.size) pairs = parsePairs(text);
  return { header: [...pairs].map(([k, v]) => `${k}=${v}`).join("; "), names: [...pairs.keys()], ...weiboCookieDates(pairs, subExpiry) };
}

export function getCookieHeader(site: CookieSite): string {
  const entry = getSetting<StoredCookies>("cookies", {})[site];
  return entry ? decryptOrEmpty(entry.enc) : "";
}

export function cookieStatus(): CookieStatus {
  const entry = getSetting<StoredCookies>("cookies", {}).weibo;
  // 早先保存的 Cookie 没记时间：现场从 Cookie 里解析
  const dates = entry && entry.loginAt === undefined ? weiboCookieDates(parsePairs(decryptOrEmpty(entry.enc))) : { loginAt: entry?.loginAt ?? null, expiresAt: entry?.expiresAt ?? null };
  return {
    weibo: {
      configured: Boolean(entry?.enc),
      names: (entry?.names ?? []).slice(0, 16),
      hasAuth: (entry?.names ?? []).some((n) => AUTH_HINT.weibo.test(n)),
      updatedAt: entry?.updatedAt ?? null,
      loginAt: dates.loginAt,
      expiresAt: dates.expiresAt,
      check: entry?.check ?? null,
    },
  };
}

export function setCookie(site: CookieSite, raw: string): CookieStatus {
  const stored = getSetting<StoredCookies>("cookies", {});
  if (!raw.trim()) {
    delete stored[site];
  } else {
    const { header, names, loginAt, expiresAt } = normalizeCookieInput(raw);
    if (!header) throw new Error("Cookie 格式无法识别：请粘贴浏览器开发者工具里请求头的 Cookie 值");
    // 换了 Cookie，上次的检查结果作废
    stored[site] = { enc: encryptSecret(header), names, updatedAt: new Date().toISOString(), loginAt, expiresAt, check: null };
  }
  setSetting("cookies", stored);
  return cookieStatus();
}

/** 记下检查结果。cookieUpdatedAt：检查开始时 Cookie 的保存时间，检查期间换了 Cookie 就不覆盖新 Cookie 的状态 */
export function saveWeiboCheck(check: WeiboCheck, cookieUpdatedAt?: string | null): CookieStatus {
  const stored = getSetting<StoredCookies>("cookies", {});
  const entry = stored.weibo;
  if (entry && (cookieUpdatedAt === undefined || cookieUpdatedAt === entry.updatedAt)) {
    stored.weibo = { ...entry, check };
    setSetting("cookies", stored);
  }
  return cookieStatus();
}

/**
 * 采集时的结果顺手更新账号状态：Cookie 失效（接口要求登录、返回登录页）记为失效；
 * 之前是失效、这次搜到了，改回正常。网络错误不算 Cookie 的问题，不改。
 */
export function recordWeiboCollect(ok: boolean, error: string | null = null): void {
  const entry = getSetting<StoredCookies>("cookies", {}).weibo;
  if (!entry) return;
  const prev = entry.check ?? null;
  const now = new Date().toISOString();
  if (!ok) {
    if (!error || !/Cookie|登录|ok=-100/.test(error)) return;
    if (prev && !prev.ok && prev.error === error) return;
    saveWeiboCheck({ ok: false, loggedIn: prev?.loggedIn ?? null, uid: prev?.uid ?? null, nickname: prev?.nickname ?? null, searchCount: null, error, checkedAt: now, via: "collect" });
  } else if (prev && !prev.ok) {
    saveWeiboCheck({ ...prev, ok: true, error: null, checkedAt: now, via: "collect" });
  }
}
