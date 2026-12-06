/**
 * 项目的点评页面：景区在 OTA、地图上的页面，目前支持携程景点页。
 * 本机采集器每轮打开这些页面，按最新读取游客点评（读页面自己加载的数据），不按关键词，直接收进对应项目。
 */

/** 一个项目最多填几个点评页面 */
export const REVIEW_PAGE_LIMIT = 10;

export type ReviewSite = "ctrip";

/** 携程景点页：https://you.ctrip.com/sight/jiuzhaigou25/1452.html */
const CTRIP_SIGHT = /^\/sight\/[a-z0-9-]+\/\d+\.html$/i;

export const REVIEW_PAGE_EXAMPLE = "https://you.ctrip.com/sight/jiuzhaigou25/1452.html";

/** 链接属于哪个点评平台（认不出返回 null） */
export function reviewSiteOf(url: string): ReviewSite | null {
  try {
    const u = new URL(url);
    if (u.hostname.toLowerCase() === "you.ctrip.com" && CTRIP_SIGHT.test(u.pathname)) return "ctrip";
  } catch {
    /* 不是链接 */
  }
  return null;
}

/** 统一成 https、去掉参数（?scene=online 之类）和 # 后面的部分；认不出的抛出能看懂的错误 */
export function normalizeReviewPage(raw: string): string {
  const text = raw.trim();
  const short = text.length > 50 ? `${text.slice(0, 50)}…` : text;
  if (/^\d+$/.test(text)) throw new Error(`「${short}」是编号，请粘贴景点页的完整链接，例如 ${REVIEW_PAGE_EXAMPLE}`);
  let u: URL;
  try {
    u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`);
  } catch {
    throw new Error(`「${short}」不是链接。请在电脑浏览器打开携程的景点页，复制地址栏里的链接，例如 ${REVIEW_PAGE_EXAMPLE}`);
  }
  const host = u.hostname.toLowerCase();
  if (!/^https?:$/.test(u.protocol)) throw new Error(`「${short}」不是网页链接`);
  if (host === "you.ctrip.com" && CTRIP_SIGHT.test(u.pathname)) return `https://you.ctrip.com${u.pathname}`;
  if (/(^|\.)ctrip\.(com|cn)$/.test(host)) {
    throw new Error(`「${short}」不是携程电脑版的景点页。请在电脑浏览器打开景点页，复制地址栏里形如 ${REVIEW_PAGE_EXAMPLE} 的链接（手机 App 分享的短链接不行）`);
  }
  if (/(^|\.)(dianping|meituan|amap|gaode)\.com$/.test(host)) {
    throw new Error(`「${short}」：美团、大众点评、高德的点评页暂时还不支持，目前只支持携程景点页`);
  }
  throw new Error(`「${short}」不是携程景点页的链接，例如 ${REVIEW_PAGE_EXAMPLE}`);
}

/** 清洗项目里填的点评页面：每行一个（也接受数组），去重，最多 10 个 */
export function cleanReviewPages(input: unknown): string[] {
  const arr = Array.isArray(input) ? input : typeof input === "string" ? input.split(/[\s,，、；;]+/) : [];
  const out: string[] = [];
  for (const raw of arr) {
    const text = String(raw ?? "").trim();
    if (!text) continue;
    const url = normalizeReviewPage(text);
    if (!out.includes(url)) out.push(url);
  }
  if (out.length > REVIEW_PAGE_LIMIT) throw new Error(`点评页面最多 ${REVIEW_PAGE_LIMIT} 个`);
  return out;
}
