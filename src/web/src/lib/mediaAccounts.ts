/**
 * 账号表格的数据处理（纯函数，测试见 tests/media-accounts.test.ts）：
 *  - 官方媒体库的账号表：一行 = 一个账号或名称（平台、账号名、微博 uid）。存储格式不变：「不限平台」的行存进
 *    MediaEntry.aliases（网站名、来源名……），标了平台的行存进 accounts；
 *  - 微博账号信息源的「其它账号」表：一行 = 一个微博账号（账号名、uid），存成 config.accounts。
 * 负责表格行和存储互转、从 Excel 粘贴多行、标出重复行、保存前的检查。
 */
import type { MediaEntry, Platform } from "../../../shared/types.ts";
import { PLATFORM_LABEL, PLATFORMS, douyinSecUidOf, kuaishouEidOf, weiboUidOf } from "../../../shared/types.ts";

/** platform 为空串 = 不限平台 */
export type AccountRow = { id: number; platform: Platform | ""; name: string; uid: string };
export type MediaNames = Pick<MediaEntry, "aliases" | "accounts">;

/** 服务端的上限（tibet/settings.ts 的 cleanMediaList），超出的会被丢掉 */
export const MEDIA_NAME_MAX = 30;
export const ACCOUNT_NAME_MAX = 40;
export const MAX_ALIASES = 80;
export const MAX_ACCOUNTS = 50;

let seq = 0;
export function newRow(platform: Platform | "" = "weibo", name = "", uid = ""): AccountRow {
  return { id: ++seq, platform, name, uid };
}

/** 存储 → 表格行：先列不限平台的名称，再列各平台账号 */
export function rowsOf(m: MediaNames): AccountRow[] {
  return [...m.aliases.map((n) => newRow("", n)), ...m.accounts.map((a) => newRow(a.platform, a.name, a.uid ?? ""))];
}

/**
 * 表格行 → 存储：去掉首尾空格和空行；uid 只有微博账号留着。
 * 填了 uid、没填账号名的微博账号也留着（名称为空），保存前 mediaProblems 会拦下来提示，免得服务端悄悄丢掉。
 */
export function namesOf(rows: AccountRow[]): MediaNames {
  const aliases: string[] = [];
  const accounts: MediaEntry["accounts"] = [];
  for (const r of rows) {
    const name = r.name.trim();
    const uid =
      r.platform === "weibo"
        ? weiboUidOf(r.uid)
        : r.platform === "douyin"
          ? douyinSecUidOf(r.uid)
          : r.platform === "kuaishou"
            ? kuaishouEidOf(r.uid)
            : "";
    if (!r.platform) {
      if (name) aliases.push(name);
    } else if (name || uid) {
      accounts.push({ platform: r.platform, name, ...(uid ? { uid } : {}) });
    }
  }
  return { aliases, accounts };
}

export const namesSig = (m: MediaNames): string => JSON.stringify([m.aliases, m.accounts]);

/** 每行和前面哪一行重复（同一平台、同名）：返回那一行的行号（从 1 起），不重复为 0 */
export function duplicateOf(rows: AccountRow[]): number[] {
  const seen = new Map<string, number>();
  return rows.map((r, i) => {
    const name = r.name.trim();
    if (!name) return 0;
    const key = `${r.platform}\u0000${name}`;
    const first = seen.get(key);
    if (first !== undefined) return first + 1;
    seen.set(key, i);
    return 0;
  });
}

const PLATFORM_WORDS: Record<string, Platform | ""> = {
  不限: "",
  不限平台: "",
  通用: "",
  全平台: "",
  网站名: "",
  来源名: "",
  微信: "wechat",
  微信公众号: "wechat",
  头条: "toutiao",
  微信视频号: "channels",
  百家号: "selfmedia",
  app: "app",
};

/** 「微博」「公众号」「抖音号」「微信公众号」「不限平台」「weibo」…… → 平台；认不出返回 undefined */
export function platformFromText(text: string): Platform | "" | undefined {
  const exact = (t: string): Platform | "" | undefined => {
    const lower = t.toLowerCase();
    if (lower in PLATFORM_WORDS) return PLATFORM_WORDS[lower];
    return PLATFORMS.find((p) => PLATFORM_LABEL[p] === t || p === lower);
  };
  const t = text.trim().replace(/\s+/g, "");
  if (!t) return undefined;
  // 「视频号」「公众号」本身就是平台名，先整词认；认不出再去掉「新浪」「账号」「号」（「抖音号」「微博账号」「新浪微博」）
  return exact(t) ?? exact(t.replace(/^新浪/, "").replace(/(?:账号|号)$/, ""));
}

const URL_START = /^(?:https?:\/\/|\/\/|www\.|(?:m\.)?weibo\.(?:com|cn)\/|(?:www\.)?douyin\.com\/|(?:www\.)?kuaishou\.com\/)/i;
const HEADER = /^(?:平台|账号|账号名|账号名称|名称|来源名|uid|微博uid|sec_uid|抖音sec_uid|eid|快手eid|账号id|主页|主页链接)$/i;

/**
 * 粘贴进表格的多行文本 → 表格行。每行可以是 Excel 复制的几列（制表符分隔）：平台、账号名、uid（或主页链接），
 * 列的顺序不限，平台和 uid 都可以没有；也认以前的「名称:uid」写法和单独一条主页链接。
 * 没写平台的：带 uid 的算微博，否则用 fallback（粘贴所在行的平台）。表头行、空行跳过。
 */
export function parsePastedAccounts(text: string, fallback: Platform | ""): AccountRow[] {
  const out: AccountRow[] = [];
  for (const line of text.split(/\r?\n/)) {
    let cells = line.split("\t").map((c) => c.trim()).filter(Boolean);
    if (!cells.length || cells.some((c) => HEADER.test(c.replace(/\s+/g, "")))) continue;
    const one = cells[0]!;
    if (cells.length === 1 && !URL_START.test(one)) {
      const pair = /^(.+?)\s*[:：]\s*(\S+)$/.exec(one);
      if (pair && (/^\d{5,20}$/.test(pair[2]!) || URL_START.test(pair[2]!))) cells = [pair[1]!, pair[2]!];
    }
    let platform: Platform | "" | undefined;
    let name = "";
    let uid = "";
    for (const c of cells) {
      if (platform === undefined) {
        const p = platformFromText(c);
        if (p !== undefined) {
          platform = p;
          continue;
        }
      }
      // 网址只当 uid 来源，不会被当成账号名；带连字符、字母的（「CCTV-13」）不当 uid
      if (URL_START.test(c) || /^\d{5,20}$/.test(c) || /^MS4w[A-Za-z0-9_-]{8,116}$/.test(c) || /^3x[a-z0-9]{10,24}$/i.test(c)) {
        const dy = douyinSecUidOf(c);
        const ks = dy ? "" : kuaishouEidOf(c);
        const wb = dy || ks ? "" : weiboUidOf(c);
        if (dy) {
          uid ||= dy;
          platform ??= "douyin";
        } else if (ks) {
          uid ||= ks;
          platform ??= "kuaishou";
        } else if (wb) {
          uid ||= wb;
          platform ??= "weibo";
        }
        continue;
      }
      name ||= c;
    }
    platform ??= uid ? "weibo" : fallback;
    uid =
      platform === "weibo"
        ? weiboUidOf(uid)
        : platform === "douyin"
          ? douyinSecUidOf(uid)
          : platform === "kuaishou"
            ? kuaishouEidOf(uid)
            : "";
    if (name || uid) out.push(newRow(platform, name.slice(0, ACCOUNT_NAME_MAX), uid));
  }
  return out;
}

export type MediaProblem = { index: number; kind: "empty" | "duplicate" | "uidNoName" | "tooMany"; text: string };

/** 保存前要拦下来的问题：这些情况服务端会悄悄丢数据（没名称或重名的媒体、没账号名的账号、超出上限的） */
export function mediaProblems(list: MediaEntry[]): MediaProblem[] {
  const out: MediaProblem[] = [];
  const seen = new Set<string>();
  list.forEach((m, index) => {
    const name = m.name.trim();
    const who = name ? `「${name}」` : `第 ${index + 1} 家媒体`;
    if (!name) out.push({ index, kind: "empty", text: `第 ${index + 1} 家媒体还没填名称` });
    else if (seen.has(name)) out.push({ index, kind: "duplicate", text: `已经有一家叫「${name}」的媒体，改个名字或删掉一家` });
    seen.add(name);
    const noName = m.accounts.filter((a) => !a.name.trim()).length;
    if (noName) out.push({ index, kind: "uidNoName", text: `${who}有 ${noName} 个微博账号填了 uid 没填账号名` });
    if (m.aliases.length > MAX_ALIASES) out.push({ index, kind: "tooMany", text: `${who}「不限平台」的名称最多 ${MAX_ALIASES} 个（现在 ${m.aliases.length} 个）` });
    if (m.accounts.length > MAX_ACCOUNTS) out.push({ index, kind: "tooMany", text: `${who}标了平台的账号最多 ${MAX_ACCOUNTS} 个（现在 ${m.accounts.length} 个）` });
  });
  return out;
}

/* ---------- 微博账号信息源的「其它账号」 ---------- */

/** 存储格式（config.accounts）：uid 必填；没填名称的，服务端存成 uid */
export type WeiboAccount = { uid: string; name: string };
export type WeiboRow = { id: number; name: string; uid: string };

export function newWeiboRow(name = "", uid = ""): WeiboRow {
  return { id: ++seq, name, uid };
}

/** 服务端的上限（collect/sources.ts 的 cleanSourceConfig） */
export const MAX_SOURCE_ACCOUNTS = 100;

/** 存储 → 表格行。名称就是 uid 的（当初没填名称）显示成空，免得同一串数字出现两遍 */
export function weiboRowsOf(list: unknown): WeiboRow[] {
  return (Array.isArray(list) ? list : []).map((a: unknown) => {
    const o = (a && typeof a === "object" ? a : {}) as Record<string, unknown>;
    const uid = String(o.uid ?? "");
    const name = String(o.name ?? "");
    return newWeiboRow(name === uid ? "" : name, uid);
  });
}

/** 表格行 → 存储：去掉首尾空格和空行；填了名称没填 uid 的留着（uid 为空），保存时服务端会报出来，不会悄悄丢掉 */
export function weiboAccountsOfRows(rows: WeiboRow[]): WeiboAccount[] {
  return rows.flatMap((r) => {
    const name = r.name.trim();
    return name || r.uid ? [{ uid: r.uid, name }] : [];
  });
}

/** 每行和前面哪一行是同一个 uid：返回那一行的行号（从 1 起），不重复为 0 */
export function duplicateUidOf(rows: { uid: string }[]): number[] {
  const seen = new Map<string, number>();
  return rows.map((r, i) => {
    if (!r.uid) return 0;
    const first = seen.get(r.uid);
    if (first !== undefined) return first + 1;
    seen.set(r.uid, i);
    return 0;
  });
}

/** 粘贴进「其它账号」表的多行文本：同 parsePastedAccounts，只要微博账号（明写了别的平台的行跳过） */
export function parsePastedWeibo(text: string): WeiboRow[] {
  return parsePastedAccounts(text, "weibo").flatMap((r) => (r.platform === "weibo" ? [{ id: r.id, name: r.name, uid: r.uid }] : []));
}
