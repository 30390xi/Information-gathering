/**
 * 简报推送渠道：
 *   - 企业微信 / 钉钉 / 飞书群机器人：发 Markdown 消息。群消息篇幅有限，只放要点和「查看完整简报」链接；
 *     钉钉、飞书开启「加签」时填签名密钥（钉钉签名拼在地址上，飞书放在请求体里）；
 *   - 自定义 Webhook：POST 完整的简报 JSON（和开放接口同一格式），填了密钥时带
 *     X-Yuqing-Signature: sha256=<HMAC-SHA256(密钥, 请求体)>，接收方据此校验来源。
 * Webhook 地址（里面带着 key / access_token）和签名密钥都加密保存，界面只显示打码后的样子。
 * 勾选了「系统预警」的渠道还会收到实时预警（见 alerts/engine.ts）。
 */
import { createHmac } from "node:crypto";
import { all, get, nowIso, parseJson, run } from "../db.ts";
import { decryptSecret, encryptSecret, maskSecret } from "../lib/crypto.ts";
import { assertFetchableUrl } from "../lib/urlguard.ts";
import { listProjects } from "../collect/projects.ts";
import { BRIEF_CHANNEL_TEXT, type BriefChannelType, type BriefChannelView, type BriefPeriod, type BriefProjectFilter, type BriefPushResult, type BriefView } from "../../shared/types.ts";
import { briefLink, getBrief, toOpenBrief } from "./store.ts";
import { dingtalkText, renderChat, type BriefMeta } from "./markdown.ts";

type ChannelRow = {
  id: number;
  name: string;
  type: string;
  url_enc: string;
  secret_enc: string;
  enabled: number;
  periods: string;
  include_overview: number;
  project_filter: string;
  alerts: number;
  last_at: string | null;
  last_ok: number | null;
  last_error: string | null;
  created_at: string;
  updated_at: string;
};

const TYPES = Object.keys(BRIEF_CHANNEL_TEXT) as BriefChannelType[];
/** 企业微信 markdown 最长 4096 字节；钉钉、飞书没有公开明确的上限，按同一标准留余量 */
const CHAT_MAX_BYTES = 4000;

let fetchImpl: typeof fetch | null = null;
/** 测试用：替换真实的网络请求 */
export function setPushFetchForTest(fn: typeof fetch | null): void {
  fetchImpl = fn;
}

function decryptOrEmpty(enc: string): string {
  if (!enc) return "";
  try {
    return decryptSecret(enc);
  } catch {
    return "";
  }
}

/** 地址打码：保留协议和域名，路径和参数（里面有密钥）只留开头 */
function maskUrl(url: string): string {
  try {
    const u = new URL(url);
    const rest = `${u.pathname}${u.search}`;
    return `${u.protocol}//${u.host}${rest.length > 12 ? `${rest.slice(0, 8)}…${maskSecret(rest).slice(-4)}` : rest}`;
  } catch {
    return maskSecret(url);
  }
}

function parseProjects(raw: string): BriefProjectFilter {
  const v = parseJson<unknown>(raw, "none");
  if (v === "all" || v === "none") return v;
  return Array.isArray(v) ? v.map(Number).filter((n) => Number.isInteger(n) && n > 0) : "none";
}

function toChannelView(r: ChannelRow): BriefChannelView {
  const url = decryptOrEmpty(r.url_enc);
  return {
    id: r.id,
    name: r.name,
    type: (TYPES.includes(r.type as BriefChannelType) ? r.type : "webhook") as BriefChannelType,
    urlMasked: url ? maskUrl(url) : "",
    hasSecret: Boolean(r.secret_enc),
    enabled: r.enabled === 1,
    periods: parseJson<BriefPeriod[]>(r.periods, ["daily", "weekly"]).filter((p) => p === "daily" || p === "weekly"),
    includeOverview: r.include_overview === 1,
    projects: parseProjects(r.project_filter),
    alerts: r.alerts === 1,
    lastAt: r.last_at,
    lastOk: r.last_ok === null ? null : r.last_ok === 1,
    lastError: r.last_error,
  };
}

export function listChannels(): BriefChannelView[] {
  return all<ChannelRow>("SELECT * FROM brief_channels ORDER BY id").map(toChannelView);
}

export function getChannel(id: number): BriefChannelView | null {
  const r = get<ChannelRow>("SELECT * FROM brief_channels WHERE id = ?", id);
  return r ? toChannelView(r) : null;
}

type ChannelInput = Omit<BriefChannelView, "id" | "urlMasked" | "hasSecret" | "lastAt" | "lastOk" | "lastError"> & { url: string | null; secret: string | null };

/** 校验表单；编辑时地址、密钥留空表示不修改，密钥填「-」表示清除 */
export function validateChannelInput(raw: Record<string, unknown>, prev?: BriefChannelView): ChannelInput {
  const name = typeof raw.name === "string" ? raw.name.trim().slice(0, 40) : prev?.name ?? "";
  if (!name) throw new Error("请填写渠道名称，例如「管理层群」");
  const type = (raw.type === undefined && prev ? prev.type : raw.type) as BriefChannelType;
  if (!TYPES.includes(type)) throw new Error("不支持的推送方式");
  const urlRaw = typeof raw.url === "string" ? raw.url.trim() : "";
  if (!urlRaw && !prev) throw new Error("请填写 Webhook 地址");
  if (urlRaw && !/^https?:\/\/[^\s]+$/i.test(urlRaw)) throw new Error("Webhook 地址要以 http:// 或 https:// 开头");
  const secretRaw = typeof raw.secret === "string" ? raw.secret.trim() : "";
  const periods = (Array.isArray(raw.periods) ? raw.periods : prev?.periods ?? ["daily", "weekly"]).filter((p): p is BriefPeriod => p === "daily" || p === "weekly");
  const known = new Set(listProjects().map((p) => p.id));
  let projects: BriefProjectFilter = prev?.projects ?? "none";
  if (raw.projects === "all" || raw.projects === "none") projects = raw.projects;
  else if (Array.isArray(raw.projects)) projects = [...new Set(raw.projects.map(Number).filter((n) => known.has(n)))];
  const includeOverview = raw.includeOverview === undefined ? prev?.includeOverview ?? true : Boolean(raw.includeOverview);
  const alerts = raw.alerts === undefined ? prev?.alerts ?? false : Boolean(raw.alerts);
  // 至少接收一样东西：简报（选了日报或周报，且选了汇总或项目简报）或系统预警
  const wantsBriefs = periods.length > 0 && (includeOverview || projects === "all" || (Array.isArray(projects) && projects.length > 0));
  if (!wantsBriefs && !alerts) {
    throw new Error(periods.length ? "请选择要推送的简报：汇总简报或项目简报，或者勾选系统预警" : "请选择这个渠道接收什么：日报、周报或系统预警");
  }
  return {
    name,
    type,
    url: urlRaw || null,
    secret: secretRaw === "-" ? "" : secretRaw || null,
    enabled: raw.enabled === undefined ? prev?.enabled ?? true : Boolean(raw.enabled),
    periods: [...new Set(periods)],
    includeOverview,
    projects,
    alerts,
  };
}

export function createChannel(input: ChannelInput): BriefChannelView {
  const now = nowIso();
  const r = run(
    `INSERT INTO brief_channels (name, type, url_enc, secret_enc, enabled, periods, include_overview, project_filter, alerts, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    input.name, input.type, encryptSecret(input.url ?? ""), input.secret ? encryptSecret(input.secret) : "", input.enabled ? 1 : 0,
    JSON.stringify(input.periods), input.includeOverview ? 1 : 0, JSON.stringify(input.projects), input.alerts ? 1 : 0, now, now,
  );
  return getChannel(r.lastInsertRowid)!;
}

export function updateChannel(id: number, input: ChannelInput): BriefChannelView | null {
  const prev = get<ChannelRow>("SELECT * FROM brief_channels WHERE id = ?", id);
  if (!prev) return null;
  run(
    `UPDATE brief_channels SET name = ?, type = ?, url_enc = ?, secret_enc = ?, enabled = ?, periods = ?, include_overview = ?, project_filter = ?, alerts = ?, updated_at = ? WHERE id = ?`,
    input.name, input.type, input.url ? encryptSecret(input.url) : prev.url_enc, input.secret === null ? prev.secret_enc : input.secret ? encryptSecret(input.secret) : "",
    input.enabled ? 1 : 0, JSON.stringify(input.periods), input.includeOverview ? 1 : 0, JSON.stringify(input.projects), input.alerts ? 1 : 0, nowIso(), id,
  );
  return getChannel(id);
}

export function deleteChannel(id: number): boolean {
  return run("DELETE FROM brief_channels WHERE id = ?", id).changes > 0;
}

/** 这份简报按推送规则该不该推到这个渠道 */
export function channelMatches(ch: BriefChannelView, b: Pick<BriefView, "scope" | "projectId" | "period">): boolean {
  if (!ch.enabled || !ch.periods.includes(b.period)) return false;
  if (b.scope === "all") return ch.includeOverview;
  if (ch.projects === "all") return true;
  if (ch.projects === "none") return false;
  return b.projectId !== null && ch.projects.includes(b.projectId);
}

/* ------------------------------------------------------------------ *
 * 发送
 * ------------------------------------------------------------------ */

export type Message = {
  title: string;
  /** 群消息正文（Markdown），不含标题 */
  body: string;
  /** 飞书卡片头的颜色：red 预警 / orange 提醒 / green 恢复 / blue 普通 */
  tone: "red" | "orange" | "green" | "blue";
  /** 自定义 Webhook 的请求体 */
  payload: Record<string, unknown>;
};

async function readJson(res: Response): Promise<{ text: string; json: Record<string, unknown> | null }> {
  const text = await res.text();
  try {
    const v = JSON.parse(text) as unknown;
    return { text, json: v && typeof v === "object" ? (v as Record<string, unknown>) : null };
  } catch {
    return { text, json: null };
  }
}

async function deliver(type: BriefChannelType, url: string, secret: string, msg: Message): Promise<void> {
  await assertFetchableUrl(url);
  let target = url;
  const headers: Record<string, string> = { "content-type": "application/json" };
  let body: Record<string, unknown>;
  if (type === "wecom") {
    body = { msgtype: "markdown", markdown: { content: `**${msg.title}**\n${msg.body}` } };
  } else if (type === "dingtalk") {
    if (secret) {
      const ts = Date.now();
      const sign = createHmac("sha256", secret).update(`${ts}\n${secret}`).digest("base64");
      target += `${url.includes("?") ? "&" : "?"}timestamp=${ts}&sign=${encodeURIComponent(sign)}`;
    }
    body = { msgtype: "markdown", markdown: { title: msg.title, text: dingtalkText(`#### ${msg.title}\n${msg.body}`) } };
  } else if (type === "feishu") {
    const card = {
      config: { wide_screen_mode: true },
      header: { title: { tag: "plain_text", content: msg.title }, template: msg.tone },
      elements: [{ tag: "markdown", content: msg.body }],
    };
    body = { msg_type: "interactive", card };
    if (secret) {
      const ts = Math.floor(Date.now() / 1000);
      body = { timestamp: String(ts), sign: createHmac("sha256", `${ts}\n${secret}`).update("").digest("base64"), ...body };
    }
  } else {
    body = msg.payload;
  }
  const text = JSON.stringify(body);
  if (type === "webhook") {
    headers["x-yuqing-event"] = String(msg.payload.event ?? "brief.ready");
    if (secret) headers["x-yuqing-signature"] = `sha256=${createHmac("sha256", secret).update(text).digest("hex")}`;
  }
  const res = await (fetchImpl ?? fetch)(target, { method: "POST", headers, body: text, signal: AbortSignal.timeout(15_000) });
  const { text: resText, json } = await readJson(res);
  if (!res.ok) throw new Error(`HTTP ${res.status}：${resText.slice(0, 160)}`);
  if (type === "webhook") return;
  // 群机器人：HTTP 200 也可能是业务错误（地址失效、签名不对、关键词不匹配、消息太长）
  const code = Number(json?.errcode ?? json?.code ?? json?.StatusCode ?? NaN);
  if (code !== 0) {
    const msgText = String(json?.errmsg ?? json?.msg ?? json?.StatusMessage ?? resText.slice(0, 160));
    throw new Error(`${BRIEF_CHANNEL_TEXT[type]}返回错误 ${Number.isNaN(code) ? "" : code}：${msgText}`.replace(/错误 ：/, "错误："));
  }
}

function briefMessage(v: BriefView): Message {
  const c = v.content!;
  const meta: BriefMeta = {
    id: v.id,
    title: v.title,
    scope: v.scope,
    period: v.period,
    window: { start: v.windowStart, end: v.windowEnd, prevStart: v.windowStart, prevEnd: v.windowEnd, partial: v.partial },
    generatedAt: v.finishedAt ?? v.createdAt,
    trigger: v.trigger,
    aiModel: v.aiModel,
  };
  const titleBytes = Buffer.byteLength(`**${v.title}**\n`, "utf8");
  return {
    title: v.title,
    body: renderChat(meta, c, { flavor: "markdown", link: briefLink(v.id), withTitle: false, maxBytes: CHAT_MAX_BYTES - titleBytes }),
    tone: c.current.highRisk > 0 ? "red" : "blue",
    payload: { event: "brief.ready", sentAt: nowIso(), brief: toOpenBrief(v) },
  };
}

function record(channelId: number, ok: boolean, error: string | null): void {
  run("UPDATE brief_channels SET last_at = ?, last_ok = ?, last_error = ? WHERE id = ?", nowIso(), ok ? 1 : 0, error, channelId);
}

async function sendTo(row: ChannelRow, msg: Message): Promise<BriefPushResult> {
  const at = nowIso();
  try {
    const url = decryptOrEmpty(row.url_enc);
    if (!url) throw new Error("Webhook 地址无法解密，请重新填写");
    await deliver(toChannelView(row).type, url, decryptOrEmpty(row.secret_enc), msg);
    record(row.id, true, null);
    return { channelId: row.id, channelName: row.name, ok: true, error: null, at };
  } catch (err) {
    const error = (err instanceof Error ? err.message : String(err)).slice(0, 300);
    record(row.id, false, error);
    return { channelId: row.id, channelName: row.name, ok: false, error, at };
  }
}

/**
 * 推送一份简报。channelIds 为空时按各渠道的推送规则挑选（定时生成后自动推送用）；
 * 指定了渠道（界面上手动选择）时不看规则，但停用的渠道不推。
 */
export async function pushBrief(id: number, channelIds: number[] | null): Promise<BriefPushResult[]> {
  const v = getBrief(id);
  if (!v || v.status !== "ready" || !v.content) throw new Error("简报还没有生成好");
  const rows = all<ChannelRow>("SELECT * FROM brief_channels WHERE enabled = 1 ORDER BY id").filter((r) =>
    channelIds ? channelIds.includes(r.id) : channelMatches(toChannelView(r), v),
  );
  if (!rows.length) return [];
  const msg = briefMessage(v);
  const results: BriefPushResult[] = [];
  for (const r of rows) results.push(await sendTo(r, msg));
  const log = [...v.pushLog, ...results].slice(-50);
  run("UPDATE briefs SET push_log = ? WHERE id = ?", JSON.stringify(log), id);
  return results;
}

/** 发一条测试消息，确认地址、加签和关键词设置都没问题 */
export async function testChannel(id: number): Promise<BriefPushResult> {
  const row = get<ChannelRow>("SELECT * FROM brief_channels WHERE id = ?", id);
  if (!row) throw new Error("渠道不存在");
  const body = "这是一条测试消息：舆情监测系统的简报推送已经连通。\n之后按推送规则生成的舆情日报、周报会发到这里。";
  return sendTo(row, { title: "舆情简报推送测试", body, tone: "blue", payload: { event: "ping", sentAt: nowIso(), message: body } });
}

/** 发给所有勾选了「系统预警」的启用渠道（实时预警用） */
export async function pushToAlertChannels(msg: Message): Promise<BriefPushResult[]> {
  const rows = all<ChannelRow>("SELECT * FROM brief_channels WHERE enabled = 1 AND alerts = 1 ORDER BY id");
  const results: BriefPushResult[] = [];
  for (const r of rows) results.push(await sendTo(r, msg));
  return results;
}

/** 勾选了「系统预警」的启用渠道 */
export function alertChannels(): { id: number; name: string }[] {
  return all<{ id: number; name: string }>("SELECT id, name FROM brief_channels WHERE enabled = 1 AND alerts = 1 ORDER BY id");
}
