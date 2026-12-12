/**
 * 微博账号检查（「系统设置 → 平台账号 → 测试连接」，保存 Cookie 后也会自动测一次）。
 *
 *   1. 身份：不跟随跳转地请求 weibo.com 首页。没登录时会跳到登录页（访客 Cookie）或访客系统（无效 Cookie）；
 *      登录了直接返回页面，从页面里的 $CONFIG 取当前用户的昵称和 uid。取不到时用分组接口拿 uid，再查昵称。
 *   2. 能不能用：用和采集完全一样的搜索请求搜一次。
 *
 * 实测（2026-12）：访客 Cookie 目前也能调用搜索接口，所以「能搜」和「登录了账号」分开报告——
 * 访客状态随时可能被微博限制，登录账号更稳。
 */
import type { HttpClient } from "../../lib/http.ts";
import type { WeiboCheck } from "../../../shared/types.ts";
import { searchWeibo } from "./weibo.ts";

const AJAX_HEADERS = { referer: "https://weibo.com/", accept: "application/json, text/plain, */*", "x-requested-with": "XMLHttpRequest" };
/** 访客和没登录时，分组接口返回的是这个默认账号的分组，不是自己的 */
const VISITOR_PLACEHOLDER_UID = "1641537045";

export type WeiboCheckResult = Omit<WeiboCheck, "checkedAt" | "via">;

/** 跳转地址是登录页、访客系统 = 没登录 */
export function isLoginRedirect(location: string): boolean {
  return /newlogin|login\.php|passport\.weibo\.(com|cn)|login\.sina\.com\.cn|visitor/i.test(location);
}

function str(v: unknown): string | null {
  if (typeof v === "string" && v.trim()) return v.trim();
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  return null;
}

/**
 * 从首页 HTML 里取当前登录用户：新版页面的 `$CONFIG = {...}`（user.screen_name / user.idstr），
 * 老版页面的 `$CONFIG['uid'] = '…'; $CONFIG['nick'] = '…'`。只在 $CONFIG 里找，避免误取页面里别人的昵称。
 * loginPage = 这其实是登录页（$CONFIG 里有 loginHeader）。
 */
export function parseWeiboHome(html: string): { uid: string | null; nickname: string | null; loginPage: boolean } {
  const legacyUid = /\$CONFIG\[['"]uid['"]\]\s*=\s*['"](\d+)['"]/.exec(html)?.[1] ?? null;
  const legacyNick = /\$CONFIG\[['"]nick['"]\]\s*=\s*['"]([^'"]+)['"]/.exec(html)?.[1] ?? null;
  if (legacyUid || legacyNick) return { uid: legacyUid, nickname: legacyNick, loginPage: false };
  const block = /\$CONFIG\s*=\s*(\{[\s\S]*?\})\s*;/.exec(html)?.[1] ?? "";
  if (!block) return { uid: null, nickname: null, loginPage: false };
  let cfg: Record<string, unknown> | null = null;
  try {
    cfg = JSON.parse(block) as Record<string, unknown>;
  } catch {
    cfg = null;
  }
  if (cfg) {
    const user = (cfg.user && typeof cfg.user === "object" ? cfg.user : {}) as Record<string, unknown>;
    const uid = str(user.idstr) ?? str(user.id) ?? str(cfg.uid);
    const nickname = str(user.screen_name) ?? str(cfg.nick) ?? str(cfg.screen_name);
    return {
      uid,
      nickname,
      // 新版已登录首页的 $CONFIG 也会携带弹窗备用的 loginHeader 配置，有 user 时属于已登录
      loginPage: !uid && !nickname && "loginHeader" in cfg,
    };
  }
  // JSON 没解析出来：在 $CONFIG 这一段里按字段找
  const nick = /"screen_name"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(block)?.[1];
  let nickname: string | null = null;
  if (nick) {
    try {
      nickname = JSON.parse(`"${nick}"`) as string;
    } catch {
      nickname = nick;
    }
  }
  const uid = /"idstr"\s*:\s*"(\d+)"/.exec(block)?.[1] ?? null;
  return { uid, nickname, loginPage: !uid && !nickname && block.includes('"loginHeader"') };
}

async function lookupNickname(http: HttpClient, cookie: string, uid: string | null): Promise<{ uid: string | null; nickname: string | null }> {
  let id = uid;
  if (!id) {
    const groups = await http.json<{ groups?: { group?: { title?: string; uid?: string }[] }[] }>("https://weibo.com/ajax/feed/allGroups", { headers: { cookie, ...AJAX_HEADERS } });
    const all = (groups.data.groups ?? []).flatMap((g) => g.group ?? []);
    const mine = all.find((g) => g.title === "全部关注") ?? all[0];
    id = mine?.uid && /^\d+$/.test(mine.uid) && mine.uid !== VISITOR_PLACEHOLDER_UID ? mine.uid : null;
  }
  if (!id) return { uid: null, nickname: null };
  const info = await http.json<{ ok?: number; data?: { user?: { screen_name?: string } } }>(`https://weibo.com/ajax/profile/info?uid=${id}`, { headers: { cookie, ...AJAX_HEADERS } });
  return { uid: id, nickname: info.data.ok === 1 ? info.data.data?.user?.screen_name ?? null : null };
}

export async function checkWeiboAccount(http: HttpClient, cookie: string): Promise<WeiboCheckResult> {
  if (!cookie) return { ok: false, loggedIn: null, uid: null, nickname: null, searchCount: null, error: "还没有保存微博 Cookie" };
  let loggedIn: boolean | null = null;
  let uid: string | null = null;
  let nickname: string | null = null;

  // 1. 身份：出错（网络、页面改版）不影响下面的可用性检查
  try {
    const home = await http.raw("https://weibo.com/", { redirect: "manual", headers: { cookie, accept: "text/html,application/xhtml+xml", referer: "https://weibo.com/" } });
    if (home.status >= 300 && home.status < 400) {
      const location = home.headers.get("location") ?? "";
      const self = /weibo\.com\/u\/(\d+)/.exec(location)?.[1];
      if (self) {
        loggedIn = true;
        uid = self;
      } else if (isLoginRedirect(location)) {
        loggedIn = false;
      }
    } else if (home.status === 200) {
      const who = parseWeiboHome(home.body);
      if (who.loginPage) loggedIn = false;
      else {
        loggedIn = true;
        uid = who.uid;
        nickname = who.nickname;
      }
    }
    if (loggedIn && !nickname) ({ uid, nickname } = await lookupNickname(http, cookie, uid));
  } catch (err) {
    console.error("[weibo] 检查登录身份失败:", err instanceof Error ? err.message : err);
  }

  // 2. 能不能用：和采集一样搜一次
  try {
    const items = await searchWeibo(http, cookie, { query: "微博", limit: 50, log: () => undefined });
    return { ok: true, loggedIn, uid, nickname, searchCount: items.length, error: null };
  } catch (err) {
    return { ok: false, loggedIn, uid, nickname, searchCount: null, error: err instanceof Error ? err.message : String(err) };
  }
}
