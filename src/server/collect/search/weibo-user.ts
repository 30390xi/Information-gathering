/**
 * 微博账号：读取官方媒体、政务账号的发文（PC 端 ajax 接口，要带微博 Cookie）。
 *
 *   按关键词 + 时间段搜某个账号的发文   weibo.com/ajax/statuses/searchProfile?uid=…&q=…&starttime=…&endtime=…&page=N
 *   不带关键词时读账号最新发文         weibo.com/ajax/statuses/mymblog?uid=…&page=N
 * 返回的博文和关键词搜索是同一种格式，转发、评论、点赞、视频播放量都在里面。
 * 补采历史时按自然月切成多个时间段，每段最多翻 MAX_PAGES 页。
 */
import type { HttpClient } from "../../lib/http.ts";
import type { RawItem } from "../types.ts";
import { __weiboInternals } from "./weibo.ts";

export type WeiboAccountRef = { uid: string; name: string };
export type WeiboUserConfig = {
  /** 同时读取官方媒体库里填了 uid 的微博账号 */
  fromMedia?: boolean;
  accounts?: WeiboAccountRef[];
  /** 只要含这些词的博文（每个词各搜一次）；留空 = 账号全部发文 */
  keywords?: string[];
  /** 定时运行时往前看几天 */
  days?: number;
};

const MAX_PAGES = 50;
const HEADERS = { referer: "https://weibo.com/", accept: "application/json, text/plain, */*", "x-requested-with": "XMLHttpRequest" };

type ListResponse = { ok?: number; data?: { list?: Record<string, unknown>[]; statuses?: Record<string, unknown>[]; total?: number }; msg?: string; url?: string };

async function getList(http: HttpClient, cookie: string, url: string): Promise<Record<string, unknown>[]> {
  const res = await http.json<ListResponse>(url, { headers: { cookie, ...HEADERS } }).catch((err: unknown) => {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(/invalid JSON/i.test(msg) ? "微博 Cookie 已失效，请重新粘贴" : msg);
  });
  if (res.data?.ok === -100) throw new Error("微博 Cookie 已失效（接口要求重新登录），请重新粘贴");
  if (res.data?.ok !== 1) throw new Error(`读取微博账号失败：${res.data?.msg ?? "ok=" + String(res.data?.ok)}`);
  return res.data.data?.list ?? res.data.data?.statuses ?? [];
}

export function profileSearchUrl(uid: string, q: string, startSec: number, endSec: number, page: number): string {
  const p = new URLSearchParams({ uid, page: String(page), q, starttime: String(startSec), endtime: String(endSec), hasori: "1", hasret: "1", hastext: "1", haspic: "1", hasvideo: "1", hasmusic: "1" });
  return `https://weibo.com/ajax/statuses/searchProfile?${p.toString()}`;
}

/** 读一个账号在某个时间段里含关键词（q 为空 = 全部）的博文 */
export async function fetchWeiboUser(
  http: HttpClient,
  cookie: string,
  account: WeiboAccountRef,
  window: { start: Date; end: Date; q: string | null },
  log: (m: string) => void = () => undefined,
): Promise<RawItem[]> {
  if (!cookie) throw new Error("未配置微博 Cookie（在「系统设置 → 平台账号」粘贴 weibo.com 登录后的 Cookie）");
  const out = new Map<string, RawItem>();
  const startMs = window.start.getTime();
  const endMs = window.end.getTime();
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const url = window.q
      ? profileSearchUrl(account.uid, window.q, Math.floor(startMs / 1000), Math.floor(endMs / 1000), page)
      : `https://weibo.com/ajax/statuses/mymblog?uid=${encodeURIComponent(account.uid)}&page=${page}&feature=0`;
    const list = await getList(http, cookie, url);
    if (!list.length) break;
    let older = false;
    for (const st of list) {
      const raw = __weiboInternals.toRawItem(st);
      if (!raw) continue;
      const t = raw.publishedAt ? Date.parse(raw.publishedAt) : NaN;
      if (Number.isFinite(t) && t < startMs) {
        older = true;
        continue;
      }
      if (Number.isFinite(t) && t >= endMs) continue;
      raw.author ??= account.name;
      out.set(raw.url, raw);
    }
    // 账号时间线按时间倒序：已经翻到时间段之前就不用再翻
    if (!window.q && older) break;
  }
  log(`微博账号「${account.name}」${window.q ? `「${window.q}」` : ""}${out.size} 条`);
  return [...out.values()];
}
