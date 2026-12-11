/**
 * 实时预警：系统出问题时（微博 Cookie 失效或快到期、信息源连续失败、本机采集器离线、采集器的平台登录失效），
 * 推送到勾选了「系统预警」的渠道（企业微信 / 钉钉 / 飞书群机器人、自定义 Webhook），不用打开后台才发现。
 *
 * 调度器每 30 秒检查一次。一个问题从出现到恢复是一条预警记录：
 *   - 出现时推送一次；从「提醒」升级为「预警」（例如 Cookie 从快到期变成已过期）时再推送一次；
 *   - 一直没解决，按「重复提醒」的间隔再推送；
 *   - 恢复了推送「已恢复」（之前推送过才发）。规则关掉、Cookie 清除、信息源停用导致的「消失」直接关闭，不推送。
 * 出现时还没有渠道接收预警的，之后加了渠道会补发。
 */
import { all, get, nowIso, parseJson, run } from "../db.ts";
import { cookieStatus, getAlertRules, getBriefSchedule } from "../settings.ts";
import { isCollectorSource, listSources } from "../collect/sources.ts";
import { collectorExists, collectorLabel, LEGACY_ID, LEGACY_OFFLINE_HOURS, listCollectors } from "../collect/collectors.ts";
import { alertChannels, pushToAlertChannels, type Message } from "../brief/push.ts";
import type { AlertKind, AlertLevel, AlertRules, AlertView, AlertsResponse, BriefPushResult } from "../../shared/types.ts";
import { COLLECTOR_SITE_LABEL } from "../../shared/types.ts";

/** quiet：被更大的问题盖住了（例如采集器离线时平台状态无从得知）——已有的预警保持原样，不新开、不推送、也不算恢复 */
export type Problem = { kind: AlertKind; target: string; level: AlertLevel; title: string; detail: string; quiet?: boolean };

const SITE_TEXT: Record<string, string> = COLLECTOR_SITE_LABEL;

type AlertRow = {
  id: number;
  kind: string;
  target: string;
  level: string;
  status: string;
  title: string;
  detail: string;
  opened_at: string;
  last_notified_at: string | null;
  notify_count: number;
  resolved_at: string | null;
  push_log: string;
};

const BJ = 8 * 3_600_000;
const bjTime = (ms: number) => new Date(ms + BJ).toISOString().slice(5, 16).replace("T", " ");
const bjDate = (iso: string) => new Date(Date.parse(iso) + BJ).toISOString().slice(0, 10);

/** 「3 小时 20 分钟」 */
export function durationText(ms: number): string {
  const m = Math.max(1, Math.round(ms / 60_000));
  if (m < 60) return `${m} 分钟`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h} 小时${m % 60 ? ` ${m % 60} 分钟` : ""}`;
  return `${Math.floor(h / 24)} 天${h % 24 ? ` ${h % 24} 小时` : ""}`;
}

function linkPath(kind: AlertKind, target: string): string {
  if (kind === "weibo_invalid" || kind === "weibo_expiring") return "/settings/accounts";
  if (kind === "source_failing") return `/sources/${encodeURIComponent(target)}`;
  return "/settings/collector";
}

function linkOf(kind: AlertKind, target: string): string | null {
  const base = getBriefSchedule().siteUrl;
  return base ? `${base}/#${linkPath(kind, target)}` : null;
}

/** 启用了的采集器平台（抖音、小红书这类采集器源没停用的）；一个都没有就不检查采集器 */
function collectorSitesInUse(): Set<string> {
  return new Set(listSources().filter((s) => s.enabled && isCollectorSource(s)).map((s) => String(s.config.site)));
}

function collectorInUse(): boolean {
  return collectorSitesInUse().size > 0;
}

/**
 * 采集器预警的 target：旧版采集器（只有一台时的老写法）离线是 ""、平台是「douyin」；
 * 新版每台电脑分开：离线是本机编号，平台是「编号:douyin」。
 */
function collectorTarget(id: string, site?: string): string {
  if (id === LEGACY_ID) return site ?? "";
  return site ? `${id}:${site}` : id;
}

function parseCollectorTarget(kind: AlertKind, target: string): { id: string; site: string | null } {
  if (kind === "collector_site") {
    const i = target.lastIndexOf(":");
    return i < 0 ? { id: LEGACY_ID, site: target } : { id: target.slice(0, i), site: target.slice(i + 1) };
  }
  return { id: target || LEGACY_ID, site: null };
}

/* ------------------------------------------------------------------ *
 * 检测：现在有哪些问题
 * ------------------------------------------------------------------ */

export function detectProblems(rules: AlertRules, now = new Date()): Problem[] {
  const out: Problem[] = [];
  const t = now.getTime();

  let weiboBroken = false;
  const w = cookieStatus().weibo;
  if (rules.weibo.enabled && w.configured) {
    const c = w.check;
    if (c && !c.ok) {
      weiboBroken = true;
      out.push({
        kind: "weibo_invalid",
        target: "",
        level: "critical",
        title: "微博 Cookie 已失效",
        detail: `${c.error ?? "搜索接口要求重新登录"}（${c.via === "collect" ? "采集时发现" : "测试时发现"}）。微博的舆情暂停更新，请用小号登录 weibo.com 后重新复制 Cookie。`,
      });
    }
    if (w.expiresAt) {
      const left = Math.ceil((Date.parse(w.expiresAt) - t) / 86_400_000);
      if (left <= 0) {
        weiboBroken = true;
        out.push({ kind: "weibo_expiring", target: "", level: "critical", title: "微博 Cookie 已过期", detail: `按 Cookie 里的到期时间，已于 ${bjDate(w.expiresAt)} 过期，请重新登录 weibo.com 后粘贴新的 Cookie。` });
      } else if (rules.weibo.expiringDays > 0 && left <= rules.weibo.expiringDays) {
        out.push({ kind: "weibo_expiring", target: "", level: "warning", title: `微博 Cookie 将在 ${left} 天后到期`, detail: `预计 ${bjDate(w.expiresAt)} 到期，到期前请重新登录 weibo.com 并粘贴新的 Cookie。` });
      }
    }
  }

  if (rules.sources.enabled) {
    for (const s of listSources()) {
      if (!s.enabled || s.lastStatus !== "failed" || s.failStreak < rules.sources.streak) continue;
      // 微博源因为 Cookie 失效而失败的，已经有 Cookie 的预警，不重复推送
      out.push({ kind: "source_failing", target: s.id, level: "warning", title: `信息源「${s.name}」连续失败 ${s.failStreak} 次`, detail: `最近一次的错误：${s.lastError ?? "未知"}`, quiet: s.type === "weibo" && weiboBroken });
    }
  }

  const inUse = collectorSitesInUse();
  if (rules.collector.enabled && inUse.size) {
    for (const c of listCollectors(rules.collector.minutes, now)) {
      const last = Date.parse(c.lastSeenAt);
      const offline = !c.online;
      // 旧版只有一台时沿用老标题（「本机采集器已离线」）；新版带上电脑的名称，几台采集器分得清
      const who = c.legacy ? "本机采集器" : `本机采集器「${collectorLabel(c)}」`;
      const mine = (c.sites ?? [...inUse]).filter((s) => inUse.has(s));
      // 这台电脑负责的平台都停用了（或者一个都没勾），它在不在线都不影响采集
      if (!mine.length) continue;
      if (offline) {
        const where = c.legacy ? "那台电脑" : `那台电脑（${collectorLabel(c)}${c.ip ? `，${c.ip}` : ""}）`;
        out.push({
          kind: "collector_offline",
          target: collectorTarget(c.id),
          level: "critical",
          title: `${who}已离线`,
          detail:
            `最后一次连接：${bjTime(last)}（${durationText(t - last)}前）。${mine.map((x) => SITE_TEXT[x] ?? x).join("、")}的舆情暂停更新，请检查${where}是否开机、采集器是否在运行。` +
            (c.heartbeatAt ? "" : `旧版采集器没有心跳，超过 ${LEGACY_OFFLINE_HOURS} 小时没取任务才判为离线；更新采集器后能在半小时内发现。`),
        });
      }
      if (rules.collector.sites) {
        for (const [site, st] of Object.entries(c.siteStatus)) {
          // 这台电脑已经不负责、或者信息源里停用了的平台，不再报
          if (st.ok || !mine.includes(site as never)) continue;
          const how = c.kind === "app" ? `打开「舆情采集器」窗口，点「${SITE_TEXT[site] ?? site}」后面的「登录」` : `运行 node scripts/local-collector.mjs login ${site}`;
          // 离线时平台状态停在离线前，不新报也不算恢复
          out.push({
            quiet: offline,
            kind: "collector_site",
            target: collectorTarget(c.id, site),
            level: "warning",
            title: `${who}：${SITE_TEXT[site] ?? site}${st.error ?? "采集受阻"}`,
            detail: `${bjTime(Date.parse(st.at))} 采集${SITE_TEXT[site] ?? site}时发现，本轮已停止采集该平台。请在采集器那台电脑上${how}重新登录，或在浏览器里手动完成验证。`,
          });
        }
      }
    }
  }
  return out;
}

/** 预警消失时，这个问题是否还「适用」：不适用（Cookie 清除、源停用、不再用采集器、规则关掉）就静默关闭，不发「已恢复」 */
function stillApplicable(row: AlertRow, rules: AlertRules): boolean {
  const kind = row.kind as AlertKind;
  if (kind === "weibo_invalid" || kind === "weibo_expiring") return rules.weibo.enabled && cookieStatus().weibo.configured;
  if (kind === "source_failing") return rules.sources.enabled && listSources().some((s) => s.id === row.target && s.enabled);
  // 采集器在后台「本机采集器」页被移除了：静默关闭
  const { id } = parseCollectorTarget(kind, row.target);
  if (!collectorExists(id)) return false;
  if (kind === "collector_site") return rules.collector.enabled && rules.collector.sites && collectorInUse();
  return rules.collector.enabled && collectorInUse();
}

/* ------------------------------------------------------------------ *
 * 消息
 * ------------------------------------------------------------------ */

export function toAlertView(r: AlertRow): AlertView {
  const kind = r.kind as AlertKind;
  return {
    id: r.id,
    kind,
    target: r.target,
    level: r.level === "critical" ? "critical" : "warning",
    status: r.status === "resolved" ? "resolved" : "open",
    title: r.title,
    detail: r.detail,
    openedAt: r.opened_at,
    lastNotifiedAt: r.last_notified_at,
    notifyCount: r.notify_count,
    resolvedAt: r.resolved_at,
    path: linkPath(kind, r.target),
    link: linkOf(kind, r.target),
    pushLog: parseJson<BriefPushResult[]>(r.push_log, []),
  };
}

function recoveredTitle(a: AlertView): string {
  if (a.kind === "weibo_invalid") return "微博 Cookie 已恢复正常";
  if (a.kind === "weibo_expiring") return "微博 Cookie 已更新";
  // 标题里带着电脑的名称（「本机采集器「办公室电脑」已离线」），恢复时沿用
  const who = /^本机采集器「(.+?)」/.exec(a.title)?.[1];
  const prefix = who ? `本机采集器「${who}」` : "本机采集器";
  if (a.kind === "collector_offline") return `${prefix}已重新连接`;
  if (a.kind === "collector_site") {
    const site = parseCollectorTarget(a.kind, a.target).site ?? "";
    return `${prefix}：${SITE_TEXT[site] ?? site}已恢复`;
  }
  const name = listSources().find((s) => s.id === a.target)?.name ?? /「(.+?)」/.exec(a.title)?.[1] ?? a.target;
  return `信息源「${name}」已恢复`;
}

export type AlertPhase = "opened" | "repeat" | "resolved";

export function alertMessage(a: AlertView, phase: AlertPhase, now = new Date()): Message {
  const t = now.getTime();
  const lines: string[] = [];
  let title: string;
  if (phase === "resolved") {
    title = `舆情系统已恢复：${recoveredTitle(a)}`;
    lines.push(`问题「${a.title}」已恢复。`, `从 ${bjTime(Date.parse(a.openedAt))} 到 ${bjTime(t)}，持续 ${durationText(t - Date.parse(a.openedAt))}。`);
  } else {
    title = `舆情系统${a.level === "critical" ? "预警" : "提醒"}：${a.title}`;
    lines.push(a.detail, `开始时间：${bjTime(Date.parse(a.openedAt))}${phase === "repeat" ? `，已持续 ${durationText(t - Date.parse(a.openedAt))}，还没有恢复` : ""}。`);
  }
  if (a.link) lines.push(`[${phase === "resolved" ? "查看" : "去处理"}](${a.link})`);
  return {
    title,
    body: lines.join("\n"),
    tone: phase === "resolved" ? "green" : a.level === "critical" ? "red" : "orange",
    payload: { event: phase === "resolved" ? "alert.resolved" : phase === "repeat" ? "alert.repeat" : "alert.opened", sentAt: now.toISOString(), alert: a },
  };
}

/* ------------------------------------------------------------------ *
 * 生命周期
 * ------------------------------------------------------------------ */

async function notify(id: number, phase: AlertPhase, now: Date): Promise<void> {
  const row = get<AlertRow>("SELECT * FROM alerts WHERE id = ?", id);
  if (!row) return;
  const results = await pushToAlertChannels(alertMessage(toAlertView(row), phase, now));
  if (!results.length) return;
  const log = [...parseJson<BriefPushResult[]>(row.push_log, []), ...results].slice(-30);
  run("UPDATE alerts SET last_notified_at = ?, notify_count = notify_count + 1, push_log = ? WHERE id = ?", now.toISOString(), JSON.stringify(log), id);
}

let busy = false;

/** 调度器每 30 秒调用一次；改了规则后也立即调用一次 */
export async function evaluateAlerts(now = new Date()): Promise<void> {
  if (busy) return;
  busy = true;
  try {
    const rules = getAlertRules();
    const problems = detectProblems(rules, now);
    const open = all<AlertRow>("SELECT * FROM alerts WHERE status = 'open'");
    const key = (kind: string, target: string) => `${kind}|${target}`;
    const openByKey = new Map(open.map((r) => [key(r.kind, r.target), r]));
    const hasChannels = alertChannels().length > 0;
    const seen = new Set<string>();

    for (const p of problems) {
      const k = key(p.kind, p.target);
      seen.add(k);
      const row = openByKey.get(k);
      if (p.quiet) continue;
      if (!row) {
        const r = run(
          "INSERT INTO alerts (kind, target, level, status, title, detail, opened_at) VALUES (?, ?, ?, 'open', ?, ?, ?)",
          p.kind, p.target, p.level, p.title, p.detail, now.toISOString(),
        );
        if (hasChannels) await notify(r.lastInsertRowid, "opened", now);
        continue;
      }
      const escalated = p.level === "critical" && row.level !== "critical";
      if (p.title !== row.title || p.detail !== row.detail || p.level !== row.level) {
        run("UPDATE alerts SET title = ?, detail = ?, level = ? WHERE id = ?", p.title, p.detail, p.level, row.id);
      }
      if (!hasChannels) continue;
      const neverSent = !row.last_notified_at;
      const repeatDue = rules.repeatHours > 0 && row.last_notified_at !== null && now.getTime() - Date.parse(row.last_notified_at) >= rules.repeatHours * 3_600_000;
      if (escalated || neverSent) await notify(row.id, "opened", now);
      else if (repeatDue) await notify(row.id, "repeat", now);
    }

    for (const row of open) {
      if (seen.has(key(row.kind, row.target))) continue;
      run("UPDATE alerts SET status = 'resolved', resolved_at = ? WHERE id = ?", now.toISOString(), row.id);
      if (rules.notifyRecovery && row.notify_count > 0 && hasChannels && stillApplicable(row, rules)) await notify(row.id, "resolved", now);
    }
  } catch (err) {
    console.error("[alerts] 检查预警出错:", err instanceof Error ? err.message : err);
  } finally {
    busy = false;
  }
}

/** 发一条测试预警到所有接收预警的渠道 */
export async function sendTestAlert(): Promise<BriefPushResult[]> {
  const body = "这是一条测试预警：舆情系统的实时预警已经连通。\n微博 Cookie 失效、信息源连续失败、本机采集器离线时会推送到这里。";
  return pushToAlertChannels({ title: "舆情系统预警测试", body, tone: "orange", payload: { event: "alert.test", sentAt: nowIso(), message: body } });
}

export function openAlerts(): AlertView[] {
  return all<AlertRow>("SELECT * FROM alerts WHERE status = 'open' ORDER BY level = 'critical' DESC, opened_at DESC").map(toAlertView);
}

export function alertsOverview(now = new Date()): AlertsResponse {
  const since = new Date(now.getTime() - 7 * 86_400_000).toISOString();
  return {
    rules: getAlertRules(),
    open: openAlerts(),
    recent: all<AlertRow>("SELECT * FROM alerts WHERE status = 'resolved' AND resolved_at >= ? ORDER BY resolved_at DESC LIMIT 30", since).map(toAlertView),
    channels: alertChannels(),
  };
}
