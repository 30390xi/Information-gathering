/**
 * 监控任务的通知投递。
 *
 * 队列就是 monitor_hits 里 notify_status = 'pending' 的行（notify_after 到点才发）：
 *   - instant：命中后立即发；batch：攒 N 分钟合并成一条；daily：每天固定时间发一份；
 *   - 免打扰时段内到期的通知顺延到时段结束；每个监控任务每小时最多发 maxPerHour 条消息；
 *   - 同一条消息里，同一事件的多源报道（标题指纹相同）只列一次；
 *   - 发送失败按 1/5/15/60 分钟重试，第 5 次仍失败标记 failed。
 */
import { lookup } from "node:dns/promises";
import { all, get, run } from "../db.ts";
import { config } from "../config.ts";
import { sendTelegramWith } from "../telegram.ts";
import { postWebhook } from "../webhook.ts";
import { sendTelegramToUser } from "../user-push.ts";
import { getMonitor, type StoredMonitor } from "./store.ts";
import { inQuiet, quietEndsAt } from "./timeutil.ts";
import { loadDocs, sourceNames } from "./matcher.ts";
import type { RadarDoc } from "./rule.ts";

export type NotifyPayload = {
  monitor: { id: number; name: string };
  hits: { title: string; url: string; source: string; publishedAt: string | null; terms: string[]; aiScore: number | null; aiReason: string | null }[];
};

export type Sender = (m: StoredMonitor, text: string, payload: NotifyPayload) => Promise<void>;

let customSender: Sender | null = null;
/** 测试用：替换真实发送。 */
export function setRadarSender(fn: Sender | null): void {
  customSender = fn;
}

const MAX_PER_MESSAGE = 15;
const TELEGRAM_LIMIT = 3800;
const RETRY_MINUTES = [1, 5, 15, 60];

async function deliver(m: StoredMonitor, text: string, payload: NotifyPayload): Promise<void> {
  if (customSender) return customSender(m, text, payload);
  if (m.ownerId !== null) {
    await sendTelegramToUser(m.ownerId, text);
    return;
  }
  if (m.notify.channel === "webhook") {
    await postWebhook(m.notify.webhookUrl, text, m.notify.webhookSecret, lookup, { type: "radar.hits", ...payload });
    return;
  }
  const chatId = m.notify.telegramChatId || config.telegramChatId;
  if (!config.telegramBotToken || !chatId) throw new Error("站点未配置 Telegram Bot（TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID）");
  await sendTelegramWith({ botToken: config.telegramBotToken, chatId }, text);
}

function fmtTime(iso: string | null, tz: string): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  try {
    return new Intl.DateTimeFormat("zh-CN", { timeZone: tz, month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false }).format(d);
  } catch {
    return iso.slice(5, 16).replace("T", " ");
  }
}

type HitRow = { id: number; item_id: number; terms: string; ai_score: number | null; ai_reason: string | null; notify_attempts: number };

/** 把命中拼成一条（或几条，超长时拆分）纯文本消息。 */
export function formatMessages(m: StoredMonitor, entries: { hit: HitRow; doc: RadarDoc }[], names = sourceNames(entries.map((e) => e.doc.sourceId))): string[] {
  const header = `📡 ${m.name} · ${entries.length} 条新命中`;
  const footer = config.publicBaseUrl ? `在信息雷达查看：${config.publicBaseUrl.replace(/\/+$/, "")}/#radar?monitor=${m.id}` : "";
  const blocks = entries.map(({ hit, doc }, i) => {
    let terms: string[] = [];
    try {
      terms = JSON.parse(hit.terms) as string[];
    } catch {
      terms = [];
    }
    const meta = [names.get(doc.sourceId) ?? doc.sourceId, fmtTime(doc.publishedAt ?? doc.seenAt, m.notify.timezone), terms.length ? `命中：${terms.slice(0, 4).join("、")}` : ""]
      .filter(Boolean)
      .join(" · ");
    const lines = [`${i + 1}. ${doc.title}`, `   ${meta}`];
    if (hit.ai_score !== null) lines.push(`   AI ${hit.ai_score} 分${hit.ai_reason ? "：" + hit.ai_reason : ""}`);
    lines.push(`   ${doc.url}`);
    return lines.join("\n");
  });
  const messages: string[] = [];
  let current = header;
  for (const block of blocks) {
    if ((current + "\n\n" + block).length > TELEGRAM_LIMIT && current !== header) {
      messages.push(current);
      current = `📡 ${m.name}（续）`;
    }
    current += "\n\n" + block;
  }
  if (footer) current += "\n\n" + footer;
  messages.push(current);
  return messages;
}

function postpone(monitorId: number, untilIso: string): void {
  run("UPDATE monitor_hits SET notify_after = ? WHERE monitor_id = ? AND notify_status = 'pending' AND notify_after < ?", untilIso, monitorId, untilIso);
}

function sentMessagesLastHour(monitorId: number, now: Date): number {
  return get<{ n: number }>(
    "SELECT COUNT(DISTINCT notified_at) AS n FROM monitor_hits WHERE monitor_id = ? AND notify_status = 'sent' AND notified_at >= ?",
    monitorId,
    new Date(now.getTime() - 3_600_000).toISOString(),
  )?.n ?? 0;
}

async function flushMonitor(m: StoredMonitor, now: Date): Promise<number> {
  if (!m.enabled || m.notify.mode === "off") {
    run("UPDATE monitor_hits SET notify_status = 'skipped' WHERE monitor_id = ? AND notify_status IN ('pending','waiting')", m.id);
    return 0;
  }
  if (m.notify.quietHours && inQuiet(m.notify.quietHours, m.notify.timezone, now)) {
    const end = quietEndsAt(m.notify.quietHours, m.notify.timezone, now);
    if (end) postpone(m.id, end.toISOString());
    return 0;
  }
  if (sentMessagesLastHour(m.id, now) >= m.notify.maxPerHour) {
    postpone(m.id, new Date(now.getTime() + 10 * 60_000).toISOString());
    return 0;
  }
  // 攒批/日报：最早的一条到点时，把该任务所有待发命中一起发；即时模式只发已到点的
  const rows = all<HitRow>(
    `SELECT id, item_id, terms, ai_score, ai_reason, notify_attempts FROM monitor_hits
      WHERE monitor_id = ? AND notify_status = 'pending'
        AND ${m.notify.mode === "instant" ? "notify_after <= ?" : "(notify_after <= ? OR notify_attempts = 0)"}
      ORDER BY id LIMIT ?`,
    m.id, now.toISOString(), MAX_PER_MESSAGE * 2,
  );
  if (!rows.length) return 0;
  const docs = new Map(loadDocs(rows.map((r) => r.item_id)).map((d) => [d.id, d]));
  const missing = rows.filter((r) => !docs.has(r.item_id)).map((r) => r.id);
  if (missing.length) run(`UPDATE monitor_hits SET notify_status = 'skipped' WHERE id IN (${missing.map(() => "?").join(",")})`, ...missing);

  // 同一事件多源报道只列一次（标题指纹相同的折叠成一条）
  const seenKeys = new Set<string>();
  const entries: { hit: HitRow; doc: RadarDoc }[] = [];
  const folded: number[] = [];
  for (const hit of rows) {
    const doc = docs.get(hit.item_id);
    if (!doc) continue;
    const key = doc.titleKey && doc.titleKey.length >= 4 ? doc.titleKey : `#${doc.id}`;
    if (seenKeys.has(key)) {
      folded.push(hit.id);
      continue;
    }
    seenKeys.add(key);
    if (entries.length < MAX_PER_MESSAGE) entries.push({ hit, doc });
  }
  if (!entries.length) return 0;
  const names = sourceNames(entries.map((e) => e.doc.sourceId));
  const payload: NotifyPayload = {
    monitor: { id: m.id, name: m.name },
    hits: entries.map(({ hit, doc }) => ({
      title: doc.title,
      url: doc.url,
      source: names.get(doc.sourceId) ?? doc.sourceId,
      publishedAt: doc.publishedAt,
      terms: (() => {
        try {
          return JSON.parse(hit.terms) as string[];
        } catch {
          return [];
        }
      })(),
      aiScore: hit.ai_score,
      aiReason: hit.ai_reason,
    })),
  };
  const ids = [...entries.map((e) => e.hit.id), ...folded];
  const marks = ids.map(() => "?").join(",");
  try {
    for (const text of formatMessages(m, entries, names)) await deliver(m, text, payload);
    const sentAt = new Date().toISOString();
    run(`UPDATE monitor_hits SET notify_status = 'sent', notified_at = ?, notify_error = NULL WHERE id IN (${marks})`, sentAt, ...ids);
    return entries.length;
  } catch (err) {
    const msg = (err instanceof Error ? err.message : String(err)).slice(0, 300);
    // 按每条自己的失败次数退避，新加入批次的命中不会继承别人的次数
    const byId = new Map(rows.map((r) => [r.id, r.notify_attempts]));
    let attempts = 0;
    for (const id of ids) {
      const n = (byId.get(id) ?? 0) + 1;
      attempts = Math.max(attempts, n);
      if (n > RETRY_MINUTES.length) {
        run("UPDATE monitor_hits SET notify_status = 'failed', notify_error = ?, notify_attempts = ? WHERE id = ?", msg, n, id);
      } else {
        const next = new Date(now.getTime() + RETRY_MINUTES[n - 1]! * 60_000).toISOString();
        run("UPDATE monitor_hits SET notify_after = ?, notify_error = ?, notify_attempts = ? WHERE id = ?", next, msg, n, id);
      }
    }
    console.warn(`[radar] 监控任务 #${m.id} 通知失败（第 ${attempts} 次）: ${msg}`);
    return 0;
  }
}

let draining = false;

/** 处理到期通知，返回发出的命中条数。 */
export async function drainNotifications(now = new Date()): Promise<number> {
  if (draining) return 0;
  draining = true;
  try {
    const monitorIds = all<{ monitor_id: number }>(
      "SELECT DISTINCT monitor_id FROM monitor_hits WHERE notify_status = 'pending' AND notify_after <= ? LIMIT 100",
      now.toISOString(),
    ).map((r) => r.monitor_id);
    let sent = 0;
    for (const id of monitorIds) {
      const m = getMonitor(id);
      if (!m) {
        run("UPDATE monitor_hits SET notify_status = 'skipped' WHERE monitor_id = ? AND notify_status = 'pending'", id);
        continue;
      }
      sent += await flushMonitor(m, now);
    }
    return sent;
  } finally {
    draining = false;
  }
}

/** 发一条测试消息，确认渠道可用。 */
export async function sendTestNotification(m: StoredMonitor): Promise<void> {
  const latest = all<HitRow>(
    "SELECT id, item_id, terms, ai_score, ai_reason, notify_attempts FROM monitor_hits WHERE monitor_id = ? AND dup_of IS NULL ORDER BY id DESC LIMIT 3",
    m.id,
  );
  const docs = new Map(loadDocs(latest.map((r) => r.item_id)).map((d) => [d.id, d]));
  const entries = latest.filter((r) => docs.has(r.item_id)).map((hit) => ({ hit, doc: docs.get(hit.item_id)! }));
  const texts = entries.length
    ? formatMessages(m, entries).map((t, i) => (i === 0 ? `【测试】\n${t}` : t))
    : [`【测试】📡 ${m.name}\n\n通知渠道工作正常。命中新内容时会以这种形式发送。`];
  const payload: NotifyPayload = { monitor: { id: m.id, name: m.name }, hits: [] };
  for (const text of texts) await deliver(m, text, payload);
}

let kickTimer: NodeJS.Timeout | null = null;
let loop: NodeJS.Timeout | null = null;

export function kickNotify(delayMs = 1_500): void {
  if (kickTimer) return;
  kickTimer = setTimeout(() => {
    kickTimer = null;
    drainNotifications().catch((err) => console.error("[radar] 通知投递失败:", err instanceof Error ? err.message : err));
  }, delayMs);
  kickTimer.unref?.();
}

export function startNotifyWorker(intervalMs = 15_000): void {
  if (loop) return;
  loop = setInterval(() => kickNotify(0), intervalMs);
  loop.unref?.();
}

export function pendingNotifyCount(): number {
  return get<{ n: number }>("SELECT COUNT(*) AS n FROM monitor_hits WHERE notify_status IN ('pending','waiting')")?.n ?? 0;
}
