/**
 * 网页里可改的设置（存在 settings 表，重启不丢）：AI 模型、采集参数、平台 Cookie。
 * 密钥与 Cookie 用 AES-GCM 加密保存，接口只返回打码后的样子。
 */
import { config } from "./config.ts";
import { get, getSetting, setSetting } from "./db.ts";
import { decryptSecret, encryptSecret, maskSecret } from "./lib/crypto.ts";
import { AI_PRESETS, type AiSettingsView, type BriefSchedule, type CollectSettings } from "../shared/types.ts";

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
 * 平台 Cookie（目前只有微博走服务端；抖音、小红书由本机采集器自己登录）
 * ------------------------------------------------------------------ */

export type CookieSite = "weibo";
type StoredCookies = Partial<Record<CookieSite, { enc: string; names: string[]; updatedAt: string }>>;

export type CookieStatus = Record<CookieSite, { configured: boolean; names: string[]; hasAuth: boolean; updatedAt: string | null }>;

const AUTH_HINT: Record<CookieSite, RegExp> = { weibo: /^(SUB|SUBP)$/ };

/** 接受浏览器复制的 Cookie 请求头（可带「Cookie:」前缀），或 Cookie-Editor 导出的 JSON 数组 */
export function normalizeCookieInput(raw: string): { header: string; names: string[] } {
  const text = raw.trim().replace(/^cookie\s*:\s*/i, "").trim();
  const pairs = new Map<string, string>();
  if (text.startsWith("[")) {
    try {
      const arr = JSON.parse(text) as { name?: unknown; value?: unknown }[];
      for (const c of arr) if (typeof c?.name === "string" && typeof c.value === "string" && c.name && c.value) pairs.set(c.name, c.value);
    } catch {
      /* 落到按分号解析 */
    }
  }
  if (!pairs.size) {
    for (const seg of text.split(";")) {
      const eq = seg.indexOf("=");
      if (eq <= 0) continue;
      const name = seg.slice(0, eq).trim();
      const value = seg.slice(eq + 1).trim().replace(/^"(.*)"$/, "$1");
      if (name && value) pairs.set(name, value);
    }
  }
  return { header: [...pairs].map(([k, v]) => `${k}=${v}`).join("; "), names: [...pairs.keys()] };
}

export function getCookieHeader(site: CookieSite): string {
  const entry = getSetting<StoredCookies>("cookies", {})[site];
  return entry ? decryptOrEmpty(entry.enc) : "";
}

export function cookieStatus(): CookieStatus {
  const stored = getSetting<StoredCookies>("cookies", {});
  const entry = stored.weibo;
  return {
    weibo: {
      configured: Boolean(entry?.enc),
      names: (entry?.names ?? []).slice(0, 16),
      hasAuth: (entry?.names ?? []).some((n) => AUTH_HINT.weibo.test(n)),
      updatedAt: entry?.updatedAt ?? null,
    },
  };
}

export function setCookie(site: CookieSite, raw: string): CookieStatus {
  const stored = getSetting<StoredCookies>("cookies", {});
  if (!raw.trim()) {
    delete stored[site];
  } else {
    const { header, names } = normalizeCookieInput(raw);
    if (!header) throw new Error("Cookie 格式无法识别：请粘贴浏览器开发者工具里请求头的 Cookie 值");
    stored[site] = { enc: encryptSecret(header), names, updatedAt: new Date().toISOString() };
  }
  setSetting("cookies", stored);
  return cookieStatus();
}
