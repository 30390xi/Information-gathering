/**
 * 网页里可改的设置（存在 settings 表，重启不丢）：AI 模型、采集参数、平台 Cookie。
 * 密钥与 Cookie 用 AES-GCM 加密保存，接口只返回打码后的样子。
 */
import { randomBytes } from "node:crypto";
import { config } from "./config.ts";
import { get, getSetting, setSetting } from "./db.ts";
import { decryptSecret, encryptSecret, maskSecret } from "./lib/crypto.ts";
import { healthOf } from "./ai/health.ts";
import {
  AI_MAX_CHAIN,
  AI_MAX_CONCURRENCY,
  AI_MAX_PROFILES,
  AI_PRESETS,
  AI_SCENES,
  AI_SCENE_TEXT,
  BUILTIN_MODEL_PRICES,
  type CookieStatusView,
  type WeiboCheck,
  BUILTIN_TOOL_PRICES,
  type AiPricing,
  type AiProfileMutation,
  type AiProfileView,
  type AiScene,
  type AiSettingsView,
  type AlertRules,
  type BriefSchedule,
  type CollectSettings,
  type ModelPrice,
} from "../shared/types.ts";

/* ------------------------------------------------------------------ *
 * AI：全局参数 + 多套模型配置 + 场景分配
 *
 * settings.ai        全局参数：总开关、每批条数、并发数、每日上限。旧版的单套连接参数也存在这里，升级后只用来迁移成第一套模型配置。
 * settings.ai_models 多套模型配置（密钥 AES-GCM 加密）与各场景的模型顺序（第一个是主模型，后面是备用）。
 *
 * 还没有 ai_models 时（老系统刚升级、或全新安装），按旧版单套配置（没有就按环境变量 AI_BASE_URL / AI_API_KEY / AI_MODEL）
 * 现场转成 id 为 default 的一套，作为研判主模型，报告跟随研判；第一次保存任何 AI 设置时写进 ai_models。
 * ------------------------------------------------------------------ */

type Connection = {
  preset: string;
  baseUrl: string;
  model: string;
  apiKeyEnc: string;
  jsonMode: boolean;
  extraBody: string;
  extraHeaders: string;
  temperature: number;
  timeoutSec: number;
};

type StoredGlobals = { enabled: boolean; batchSize: number; concurrency: number; dailyLimit: number };
type StoredAi = StoredGlobals & Partial<Connection>;
type StoredProfile = Connection & { id: string; name: string; enabled: boolean };
type StoredModels = { profiles: StoredProfile[]; scenes: Record<AiScene, string[]> };

/** 调模型要用的连接参数 */
export type AiConnection = Omit<Connection, "apiKeyEnc" | "preset"> & { apiKey: string };
/** 一套模型配置（密钥已解密，只在服务端用） */
export type AiProfile = AiConnection & { id: string; name: string; enabled: boolean; preset: string };
export type AiGlobals = StoredGlobals;
/** 旧版单套配置的形状：全局参数 + 一套模型的连接参数（测试钩子、旧代码沿用） */
export type AiSettings = AiGlobals & AiConnection & { preset: string };

const deepseek = AI_PRESETS.deepseek!;
const LEGACY_ID = "default";

// 并发默认 1（一批回来再发下一批）：有的服务商（尤其免费额度）限制并发数，默认不去碰
const DEFAULT_GLOBALS: StoredGlobals = { enabled: true, batchSize: 8, concurrency: 1, dailyLimit: 3000 };

const DEFAULT_CONNECTION: Connection = {
  preset: "deepseek",
  baseUrl: deepseek.baseUrl,
  model: deepseek.model,
  apiKeyEnc: "",
  jsonMode: true,
  extraBody: deepseek.extraBody,
  extraHeaders: "",
  temperature: 0,
  timeoutSec: 90,
};

function clampNum(v: unknown, fallback: number, min: number, max: number): number {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(Math.max(n, min), max) : fallback;
}

function decryptOrEmpty(enc: string): string {
  if (!enc) return "";
  try {
    return decryptSecret(enc);
  } catch {
    return "";
  }
}

function isLocalBase(baseUrl: string): boolean {
  try {
    const host = new URL(baseUrl).hostname;
    return host === "localhost" || host === "127.0.0.1" || host.startsWith("192.168.") || host.startsWith("10.") || host.endsWith(".local");
  } catch {
    return false;
  }
}

/** 接口地址是不是 DeepSeek 官方的（api.deepseek.com 等） */
export function isDeepseekUrl(baseUrl: string): boolean {
  try {
    return /(^|\.)deepseek\.com$/i.test(new URL(baseUrl).hostname);
  } catch {
    return false;
  }
}

/** 额外请求参数：必须是 JSON 对象 */
export function parseExtraBody(text: string): Record<string, unknown> {
  const t = text.trim();
  if (!t) return {};
  const v = JSON.parse(t) as unknown;
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("额外请求参数必须是 JSON 对象");
  return v as Record<string, unknown>;
}

export function parseExtraHeaders(text: string): Record<string, string> {
  const t = text.trim();
  if (!t) return {};
  const v = JSON.parse(t) as unknown;
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("额外请求头必须是 JSON 对象");
  const out: Record<string, string> = {};
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    const key = k.trim();
    if (!key) continue;
    if (typeof val !== "string" && typeof val !== "number" && typeof val !== "boolean") throw new Error(`请求头「${key}」的值必须是字符串`);
    out[key] = String(val);
  }
  return out;
}

function storedAiRaw(): Partial<StoredAi> | null {
  return getSetting<Partial<StoredAi> | null>("ai", null);
}

export function getAiGlobals(): AiGlobals {
  const raw = storedAiRaw() ?? {};
  return {
    enabled: raw.enabled !== false,
    batchSize: Math.round(clampNum(raw.batchSize, DEFAULT_GLOBALS.batchSize, 1, 20)),
    concurrency: Math.round(clampNum(raw.concurrency, DEFAULT_GLOBALS.concurrency, 1, AI_MAX_CONCURRENCY)),
    dailyLimit: Math.round(clampNum(raw.dailyLimit, DEFAULT_GLOBALS.dailyLimit, 0, 1_000_000)),
  };
}

/** 没起名字时按服务商和模型起一个 */
function profileNameFor(c: Pick<Connection, "baseUrl" | "model">): string {
  if (isDeepseekUrl(c.baseUrl)) return `DeepSeek（${c.model || "未填模型"}）`;
  if (c.model) return c.model.slice(0, 40);
  try {
    return new URL(c.baseUrl).hostname.slice(0, 40);
  } catch {
    return "自定义模型";
  }
}

/** 读出来的连接参数逐项兜底（与旧版读取单套配置的规则一致，迁移不丢、不改值） */
function cleanConnection(raw: Partial<Connection>): Connection {
  return {
    preset: typeof raw.preset === "string" ? raw.preset : DEFAULT_CONNECTION.preset,
    baseUrl: typeof raw.baseUrl === "string" ? raw.baseUrl : DEFAULT_CONNECTION.baseUrl,
    model: typeof raw.model === "string" ? raw.model : DEFAULT_CONNECTION.model,
    apiKeyEnc: typeof raw.apiKeyEnc === "string" ? raw.apiKeyEnc : "",
    jsonMode: raw.jsonMode !== false,
    extraBody: typeof raw.extraBody === "string" ? raw.extraBody : "",
    extraHeaders: typeof raw.extraHeaders === "string" ? raw.extraHeaders : "",
    temperature: clampNum(raw.temperature, DEFAULT_CONNECTION.temperature, 0, 2),
    timeoutSec: clampNum(raw.timeoutSec, DEFAULT_CONNECTION.timeoutSec, 10, 600),
  };
}

/** 旧版单套配置（没有就用环境变量）转成的第一套模型配置 */
function legacyProfile(): StoredProfile {
  const raw = storedAiRaw();
  let conn: Connection;
  if (!raw) {
    // 首次启动：可用环境变量预填
    const custom = Boolean(config.aiBaseUrl) && !/deepseek\.com/i.test(config.aiBaseUrl);
    conn = {
      ...DEFAULT_CONNECTION,
      baseUrl: config.aiBaseUrl || DEFAULT_CONNECTION.baseUrl,
      model: config.aiModel || DEFAULT_CONNECTION.model,
      apiKeyEnc: config.aiApiKey ? encryptSecret(config.aiApiKey) : "",
      preset: custom ? "custom" : "deepseek",
      extraBody: custom ? "" : DEFAULT_CONNECTION.extraBody,
    };
  } else {
    conn = cleanConnection(raw);
  }
  return { id: LEGACY_ID, name: profileNameFor(conn), enabled: true, ...conn };
}

function cleanStoredProfile(v: unknown): StoredProfile | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Partial<StoredProfile>;
  if (typeof o.id !== "string" || !o.id) return null;
  const conn = cleanConnection(o);
  return { id: o.id, name: typeof o.name === "string" && o.name.trim() ? o.name.trim().slice(0, 40) : profileNameFor(conn), enabled: o.enabled !== false, ...conn };
}

function storedModels(): StoredModels {
  const raw = getSetting<Partial<StoredModels> | null>("ai_models", null);
  if (!raw || !Array.isArray(raw.profiles)) {
    const p = legacyProfile();
    return { profiles: [p], scenes: { sentiment: [p.id], report: [] } };
  }
  const profiles: StoredProfile[] = [];
  for (const x of raw.profiles) {
    const p = cleanStoredProfile(x);
    if (p && !profiles.some((q) => q.id === p.id)) profiles.push(p);
  }
  const ids = new Set(profiles.map((p) => p.id));
  const chain = (v: unknown) => (Array.isArray(v) ? [...new Set(v.map(String))].filter((id) => ids.has(id)).slice(0, AI_MAX_CHAIN) : []);
  return { profiles, scenes: { sentiment: chain(raw.scenes?.sentiment), report: chain(raw.scenes?.report) } };
}

function saveModels(m: StoredModels): void {
  setSetting("ai_models", m);
}

/** 写任何 AI 设置之前：还是旧版单套配置时，先把转出来的第一套落盘（环境变量里的密钥也从这时起固定下来） */
function ensureModelsSaved(): void {
  if (!getSetting<unknown>("ai_models", null)) saveModels(storedModels());
}

function resolve(p: StoredProfile): AiProfile {
  const { apiKeyEnc, ...rest } = p;
  return { ...rest, apiKey: decryptOrEmpty(apiKeyEnc) };
}

export function listAiProfiles(): AiProfile[] {
  return storedModels().profiles.map(resolve);
}

/** 能不能用：启用了、地址和模型都填了、有密钥（本地模型可以不填）。requireKey = false 时不看密钥（测试钩子） */
export function profileUsable(p: Pick<AiProfile, "enabled" | "baseUrl" | "model" | "apiKey">, requireKey = true): boolean {
  return p.enabled && Boolean(p.baseUrl && p.model) && (!requireKey || Boolean(p.apiKey) || isLocalBase(p.baseUrl));
}

function sceneIds(scene: AiScene, m: StoredModels): string[] {
  return scene === "report" && !m.scenes.report.length ? m.scenes.sentiment : m.scenes[scene];
}

/** 场景实际用的模型顺序（报告没单独指定时跟随研判），含停用、没配好的，调用方自己筛 */
export function sceneProfiles(scene: AiScene): AiProfile[] {
  const m = storedModels();
  const byId = new Map(m.profiles.map((p) => [p.id, p]));
  return sceneIds(scene, m).flatMap((id) => {
    const p = byId.get(id);
    return p ? [resolve(p)] : [];
  });
}

/** 总开关打开，且这个场景至少有一套能用的模型 */
export function aiReady(scene: AiScene = "sentiment"): boolean {
  return getAiGlobals().enabled && sceneProfiles(scene).some((p) => profileUsable(p));
}

/** AI 不可用时给界面看的原因 */
export function aiBlockedText(scene: AiScene = "sentiment"): string {
  if (!getAiGlobals().enabled) return "AI 研判已关闭";
  if (sceneProfiles(scene).length) return "AI 未配置（系统设置 → AI 模型）";
  // 报告跟随研判时，缺的其实是研判的模型
  const own = scene === "report" && !storedModels().scenes.report.length ? "sentiment" : scene;
  return `AI 未配置：「${AI_SCENE_TEXT[own]}」还没有指定模型（系统设置 → AI 模型）`;
}

export function settingsFor(p: AiProfile, g: AiGlobals = getAiGlobals()): AiSettings {
  return { ...g, preset: p.preset, baseUrl: p.baseUrl, model: p.model, apiKey: p.apiKey, jsonMode: p.jsonMode, extraBody: p.extraBody, extraHeaders: p.extraHeaders, temperature: p.temperature, timeoutSec: p.timeoutSec };
}

/** 旧接口：全局参数 + 舆情研判主模型的连接参数 */
export function getAiSettings(): AiSettings {
  const p = sceneProfiles("sentiment")[0] ?? resolve({ ...DEFAULT_CONNECTION, id: "", name: "", enabled: true });
  return settingsFor(p);
}

export function aiUsedToday(): number {
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  return get<{ n: number }>("SELECT COUNT(*) AS n FROM mentions WHERE ai_status = 'done' AND ai_at >= ?", start.toISOString())?.n ?? 0;
}

function profileView(p: AiProfile): AiProfileView {
  return {
    id: p.id,
    name: p.name,
    enabled: p.enabled,
    preset: p.preset,
    baseUrl: p.baseUrl,
    model: p.model,
    hasApiKey: Boolean(p.apiKey),
    apiKeyMasked: maskSecret(p.apiKey),
    jsonMode: p.jsonMode,
    extraBody: p.extraBody,
    extraHeaders: p.extraHeaders,
    temperature: p.temperature,
    timeoutSec: p.timeoutSec,
    complete: profileUsable({ ...p, enabled: true }),
    deepseek: isDeepseekUrl(p.baseUrl),
  };
}

export function aiSettingsView(): AiSettingsView {
  const g = getAiGlobals();
  const m = storedModels();
  const profiles = m.profiles.map(resolve);
  const byId = new Map(profiles.map((p) => [p.id, p]));
  return {
    ...g,
    usedToday: aiUsedToday(),
    ready: g.enabled && sceneIds("sentiment", m).some((id) => byId.has(id) && profileUsable(byId.get(id)!)),
    profiles: profiles.map(profileView),
    scenes: { sentiment: [...m.scenes.sentiment], report: [...m.scenes.report] },
    health: profiles.map((p) => healthOf(p.id)),
    hasDeepseekKey: Boolean(deepseekKeyFromAi()),
  };
}

function cleanBaseUrl(v: string): string {
  const url = v.trim().replace(/\/+$/, "").replace(/\/chat\/completions$/, "");
  if (url && !/^https?:\/\//i.test(url)) throw new Error("接口地址必须以 http:// 或 https:// 开头");
  return url;
}

/**
 * 把表单 / 接口传来的字段合并进一套配置。密钥：留空表示不修改，clearApiKey = true 才清除。
 * 改了地址或模型时检查必填；只开关启用、换密钥时不检查（迁移来的老配置可能本来就没填全）。
 */
function applyProfileInput(cur: StoredProfile, patch: Record<string, unknown>): StoredProfile {
  const next: StoredProfile = { ...cur };
  if (typeof patch.name === "string") next.name = patch.name.trim().slice(0, 40);
  if (patch.enabled !== undefined) next.enabled = Boolean(patch.enabled);
  if (typeof patch.preset === "string") next.preset = patch.preset in AI_PRESETS ? patch.preset : "custom";
  if (typeof patch.baseUrl === "string") next.baseUrl = cleanBaseUrl(patch.baseUrl);
  if (typeof patch.model === "string") next.model = patch.model.trim().slice(0, 120);
  if (typeof patch.apiKey === "string" && patch.apiKey.trim()) next.apiKeyEnc = encryptSecret(patch.apiKey.trim());
  if (patch.clearApiKey === true) next.apiKeyEnc = "";
  if (patch.jsonMode !== undefined) next.jsonMode = Boolean(patch.jsonMode);
  if (typeof patch.extraBody === "string") {
    parseExtraBody(patch.extraBody);
    next.extraBody = patch.extraBody.trim();
  }
  if (typeof patch.extraHeaders === "string") {
    parseExtraHeaders(patch.extraHeaders);
    next.extraHeaders = patch.extraHeaders.trim();
  }
  if (patch.temperature !== undefined) next.temperature = clampNum(patch.temperature, cur.temperature, 0, 2);
  if (patch.timeoutSec !== undefined) next.timeoutSec = clampNum(patch.timeoutSec, cur.timeoutSec, 10, 600);
  if (typeof patch.baseUrl === "string" || typeof patch.model === "string") {
    if (!next.baseUrl) throw new Error("请填写接口地址");
    if (!next.model) throw new Error("请填写模型名");
  }
  if (!next.name) next.name = profileNameFor(next);
  return next;
}

function presetProfile(id: string, presetKey: unknown): StoredProfile {
  const key = typeof presetKey === "string" && presetKey in AI_PRESETS ? presetKey : "custom";
  const p = AI_PRESETS[key]!;
  return { ...DEFAULT_CONNECTION, id, name: "", enabled: true, preset: key, baseUrl: p.baseUrl, model: p.model, jsonMode: p.jsonMode, extraBody: p.extraBody };
}

function newProfileId(m: StoredModels): string {
  const used = new Set(m.profiles.map((p) => p.id));
  let id = "";
  do id = `m_${randomBytes(4).toString("hex")}`;
  while (used.has(id));
  return id;
}

function findProfile(m: StoredModels, id: string): StoredProfile {
  const p = m.profiles.find((x) => x.id === id);
  if (!p) throw new Error("模型配置不存在");
  return p;
}

export function createAiProfile(input: Record<string, unknown>): AiProfileMutation {
  ensureModelsSaved();
  const m = storedModels();
  if (m.profiles.length >= AI_MAX_PROFILES) throw new Error(`最多保存 ${AI_MAX_PROFILES} 套模型配置`);
  const base = presetProfile(newProfileId(m), input.preset);
  const p = applyProfileInput(base, { baseUrl: base.baseUrl, model: base.model, ...input });
  m.profiles.push(p);
  // 研判还没有指定模型时，第一套就当主模型
  if (!m.scenes.sentiment.length) m.scenes.sentiment = [p.id];
  saveModels(m);
  return { ai: aiSettingsView(), profileId: p.id, removedFrom: [] };
}

export function updateAiProfile(id: string, patch: Record<string, unknown>): AiProfileMutation {
  ensureModelsSaved();
  const m = storedModels();
  const i = m.profiles.indexOf(findProfile(m, id));
  m.profiles[i] = applyProfileInput(m.profiles[i]!, patch);
  saveModels(m);
  return { ai: aiSettingsView(), profileId: id, removedFrom: [] };
}

/** 复制一套（连同密钥），名字后面加「副本」，不进任何场景 */
export function duplicateAiProfile(id: string): AiProfileMutation {
  ensureModelsSaved();
  const m = storedModels();
  if (m.profiles.length >= AI_MAX_PROFILES) throw new Error(`最多保存 ${AI_MAX_PROFILES} 套模型配置`);
  const src = findProfile(m, id);
  const names = new Set(m.profiles.map((p) => p.name));
  let name = `${src.name.slice(0, 34)} 副本`;
  for (let n = 2; names.has(name); n += 1) name = `${src.name.slice(0, 32)} 副本 ${n}`;
  const copy: StoredProfile = { ...src, id: newProfileId(m), name };
  m.profiles.push(copy);
  saveModels(m);
  return { ai: aiSettingsView(), profileId: copy.id, removedFrom: [] };
}

/** 删除；场景里引用了它的一并移除 */
export function deleteAiProfile(id: string): AiProfileMutation {
  ensureModelsSaved();
  const m = storedModels();
  findProfile(m, id);
  m.profiles = m.profiles.filter((p) => p.id !== id);
  const removedFrom = AI_SCENES.filter((scene) => m.scenes[scene].includes(id));
  for (const scene of removedFrom) m.scenes[scene] = m.scenes[scene].filter((x) => x !== id);
  saveModels(m);
  return { ai: aiSettingsView(), profileId: id, removedFrom };
}

/**
 * 测试连接用的配置：
 * - profileId 指定已保存的一套；同时传了 profile（表单上还没保存的改动）就在它上面改，密钥留空沿用这套已保存的；
 * - 只传 profile：新增中、还没保存的一套，只用表单里填的密钥（不会借用别的配置的密钥）；
 * - 都不传：测研判主模型。
 */
export function profileForTest(body: Record<string, unknown>): { profile: AiProfile; saved: boolean } {
  const m = storedModels();
  const id = typeof body.profileId === "string" && body.profileId ? body.profileId : null;
  const draft = body.profile && typeof body.profile === "object" ? (body.profile as Record<string, unknown>) : null;
  const base = id
    ? findProfile(m, id)
    : draft
      ? presetProfile("", draft.preset)
      : sceneIds("sentiment", m).map((x) => m.profiles.find((p) => p.id === x)).find(Boolean) ?? m.profiles[0];
  if (!base) throw new Error("还没有模型配置");
  const p = draft ? applyProfileInput(base, { baseUrl: base.baseUrl, model: base.model, ...draft }) : base;
  return { profile: resolve(p), saved: Boolean(base.id && !draft) };
}

export type AiSettingsPatch = {
  enabled?: unknown;
  batchSize?: unknown;
  concurrency?: unknown;
  dailyLimit?: unknown;
  /** 各场景的模型顺序（第一个是主模型）；report 传空数组表示跟随研判 */
  scenes?: Partial<Record<AiScene, unknown>>;
  /** 以下是旧接口的单套连接参数：改的是舆情研判的主模型 */
  preset?: unknown;
  baseUrl?: unknown;
  model?: unknown;
  apiKey?: unknown;
  jsonMode?: unknown;
  extraBody?: unknown;
  temperature?: unknown;
  timeoutSec?: unknown;
};

const LEGACY_CONNECTION_KEYS = ["preset", "baseUrl", "model", "apiKey", "jsonMode", "extraBody", "temperature", "timeoutSec"] as const;

/** 改全局参数、场景分配；兼容旧接口直接改连接参数（落到研判主模型上） */
export function updateAiSettings(patch: AiSettingsPatch): AiSettingsView {
  ensureModelsSaved();
  const m = storedModels();
  let modelsChanged = false;

  if (patch.scenes && typeof patch.scenes === "object") {
    const ids = new Set(m.profiles.map((p) => p.id));
    for (const scene of AI_SCENES) {
      const v = patch.scenes[scene];
      if (v === undefined) continue;
      if (!Array.isArray(v)) throw new Error("场景的模型顺序格式不对");
      const chain = [...new Set(v.map(String))];
      const missing = chain.find((x) => !ids.has(x));
      if (missing) throw new Error(`模型配置不存在：${missing}`);
      if (chain.length > AI_MAX_CHAIN) throw new Error(`每个场景最多排 ${AI_MAX_CHAIN} 套模型（1 个主模型 + ${AI_MAX_CHAIN - 1} 个备用）`);
      m.scenes[scene] = chain;
      modelsChanged = true;
    }
  }

  const legacy: Record<string, unknown> = {};
  for (const k of LEGACY_CONNECTION_KEYS) if (patch[k] !== undefined) legacy[k] = patch[k];
  if (Object.keys(legacy).length) {
    // 旧接口传空字符串表示清除密钥
    if (legacy.apiKey === "") legacy.clearApiKey = true;
    const primary = m.scenes.sentiment[0];
    if (primary) {
      const i = m.profiles.findIndex((p) => p.id === primary);
      m.profiles[i] = applyProfileInput(m.profiles[i]!, legacy);
    } else {
      if (m.profiles.length >= AI_MAX_PROFILES) throw new Error(`最多保存 ${AI_MAX_PROFILES} 套模型配置`);
      const base = presetProfile(newProfileId(m), legacy.preset ?? "deepseek");
      const p = applyProfileInput(base, legacy);
      m.profiles.push(p);
      m.scenes.sentiment = [p.id];
    }
    modelsChanged = true;
  }
  if (modelsChanged) saveModels(m);

  if (patch.enabled !== undefined || patch.batchSize !== undefined || patch.concurrency !== undefined || patch.dailyLimit !== undefined) {
    const cur = getAiGlobals();
    const next: StoredGlobals = {
      enabled: patch.enabled === undefined ? cur.enabled : Boolean(patch.enabled),
      batchSize: patch.batchSize === undefined ? cur.batchSize : Math.round(clampNum(patch.batchSize, cur.batchSize, 1, 20)),
      concurrency: patch.concurrency === undefined ? cur.concurrency : Math.round(clampNum(patch.concurrency, cur.concurrency, 1, AI_MAX_CONCURRENCY)),
      dailyLimit: patch.dailyLimit === undefined ? cur.dailyLimit : Math.round(clampNum(patch.dailyLimit, cur.dailyLimit, 0, 1_000_000)),
    };
    // 旧版的连接参数原样留在 settings.ai 里（已经迁移进 ai_models，不再读取）
    setSetting("ai", { ...(storedAiRaw() ?? {}), ...next });
  }
  return aiSettingsView();
}

/**
 * 「DeepSeek 联网搜索」和正文兜底复用 AI 设置里的 DeepSeek 密钥：
 * 已启用的模型配置里，接口地址是 DeepSeek 官方且填了密钥的都行。优先研判场景里排在前面的（主模型优先），
 * 其次报告场景的，最后按模型列表的顺序。
 */
export function deepseekKeyFromAi(): string {
  const m = storedModels();
  const byId = new Map(m.profiles.map((p) => [p.id, p]));
  for (const id of new Set([...m.scenes.sentiment, ...m.scenes.report, ...m.profiles.map((p) => p.id)])) {
    const p = byId.get(id);
    if (!p || !p.enabled || !isDeepseekUrl(p.baseUrl)) continue;
    const key = decryptOrEmpty(p.apiKeyEnc);
    if (key) return key;
  }
  return "";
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
