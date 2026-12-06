/**
 * 新闻正文抽取（轻量版 readability）。
 *
 * 1. 先按国内新闻站常见的正文容器查找（#artibody、.TRS_Editor、#js_content……）；
 * 2. 找不到时给每个块级元素打分：直接子段落的文字越多分越高，链接文字占比高的扣分；
 * 3. 发布时间优先取 meta（article:published_time / publishdate 等），其次取正文附近的日期写法。
 * 抽不出 80 字以上正文时返回空正文，调用方可以改用兜底方式。
 */
import { parse, type HTMLElement } from "node-html-parser";
import { cleanText, decodeEntities } from "./normalize.ts";

export type Article = {
  title: string;
  content: string;
  description: string;
  siteName: string | null;
  author: string | null;
  publishedAt: string | null;
};

export const CONTENT_MAX = 20_000;
const MIN_CONTENT = 80;

const KNOWN_SELECTORS = [
  "#js_content",
  ".rich_media_content",
  "#artibody",
  ".article-content",
  ".article_content",
  ".articleContent",
  ".article-body",
  ".article-detail",
  ".TRS_Editor",
  ".trs_editor_view",
  "#zoom",
  "#ozoom",
  ".left_zw",
  ".news_txt",
  ".news-content",
  ".news_content",
  ".detail-content",
  ".content-article",
  ".post_body",
  ".post-content",
  ".entry-content",
  "#Cnt-Main-Article-QQ",
  "article",
  "#article",
  ".article",
  "#content",
  ".content",
  ".detail",
  ".main-text",
  ".text",
];

const NOISE_TAGS = ["script", "style", "noscript", "iframe", "form", "header", "footer", "nav", "aside", "button", "select", "svg", "textarea"];
const NOISE_ATTR_RE =
  /(^|[-_\s])(comment|comments|footer|header|nav|navbar|menu|sidebar|side-bar|share|sharing|related|recommend|advert|ads?|banner|copyright|breadcrumb|crumb|toolbar|login|popup|qrcode|hotnews|hot-news|rank|ranking|tags?-list|pagination|pager)([-_\s]|$)/i;

const NOISE_LINE_RE = /^(分享到|分享至|扫一扫|扫描二维码|责任编辑|编辑[:：]|审核[:：]|校对[:：]|打印|关闭窗口|【打印】|【关闭】|上一篇|下一篇|相关阅读|相关新闻|推荐阅读|返回顶部|字号[:：]?|[【\[]?(大|中|小)[】\]]?$)/;

function meta(root: HTMLElement, names: string[]): string {
  for (const name of names) {
    const el =
      root.querySelector(`meta[property="${name}"]`) ??
      root.querySelector(`meta[name="${name}"]`) ??
      root.querySelector(`meta[itemprop="${name}"]`);
    const v = el?.getAttribute("content")?.trim();
    if (v) return decodeEntities(v);
  }
  return "";
}

const DATE_RE = /(20\d{2})\s*[-年/.]\s*(\d{1,2})\s*[-月/.]\s*(\d{1,2})\s*日?(?:\s*(\d{1,2})[:：](\d{2})(?:[:：](\d{2}))?)?/;

/** 「2026-12-03 14:47」「2026年12月3日 14:47」→ ISO（按北京时间理解没有时区的写法）。 */
export function parseCnDateTime(text: string): string | null {
  const m = DATE_RE.exec(text);
  if (!m) return null;
  const [y, mo, d, h, mi, s] = [m[1], m[2], m[3], m[4] ?? "0", m[5] ?? "0", m[6] ?? "0"].map(Number) as number[];
  if (mo! < 1 || mo! > 12 || d! < 1 || d! > 31 || h! > 23 || mi! > 59) return null;
  const utc = Date.UTC(y!, mo! - 1, d!, h! - 8, mi!, s!);
  const iso = new Date(utc);
  if (Number.isNaN(iso.getTime())) return null;
  // 未来一天以上的日期多半是误识别
  if (utc > Date.now() + 86_400_000) return null;
  return iso.toISOString();
}

function parseMetaDate(v: string): string | null {
  if (!v) return null;
  if (/^\d{10}$/.test(v)) return new Date(Number(v) * 1000).toISOString();
  if (/^\d{13}$/.test(v)) return new Date(Number(v)).toISOString();
  // 带时区的 ISO 直接解析；没有时区的按北京时间
  if (/[T\s]\d{1,2}:\d{2}.*(Z|[+-]\d{2}:?\d{2})$/.test(v)) {
    const d = new Date(v);
    if (!Number.isNaN(d.getTime())) return d.toISOString();
  }
  return parseCnDateTime(v);
}

function textLen(el: HTMLElement): number {
  return el.text.replace(/\s+/g, "").length;
}

function linkDensity(el: HTMLElement): number {
  const total = textLen(el);
  if (!total) return 1;
  let links = 0;
  for (const a of el.querySelectorAll("a")) links += textLen(a);
  return links / total;
}

function stripNoise(root: HTMLElement): void {
  for (const tag of NOISE_TAGS) for (const el of root.querySelectorAll(tag)) el.remove();
  for (const el of root.querySelectorAll("[class], [id]")) {
    const attr = `${el.getAttribute("class") ?? ""} ${el.getAttribute("id") ?? ""}`;
    if (!NOISE_ATTR_RE.test(attr)) continue;
    // 正文容器本身的 class 也可能带 content-header 之类的词：文字很多且链接少的不删
    if (textLen(el) > 400 && linkDensity(el) < 0.2) continue;
    el.remove();
  }
}

function byKnownSelector(root: HTMLElement): HTMLElement | null {
  for (const sel of KNOWN_SELECTORS) {
    let nodes: HTMLElement[] = [];
    try {
      nodes = root.querySelectorAll(sel);
    } catch {
      continue;
    }
    let best: HTMLElement | null = null;
    let bestLen = 0;
    for (const el of nodes) {
      const len = textLen(el);
      if (len > bestLen && linkDensity(el) < 0.45) {
        best = el;
        bestLen = len;
      }
    }
    if (best && bestLen >= 200) return best;
  }
  return null;
}

function directTextLen(el: HTMLElement): number {
  let n = 0;
  for (const child of el.childNodes) if (child.nodeType === 3) n += child.text.replace(/\s+/g, "").length;
  return n;
}

function byScore(root: HTMLElement): HTMLElement | null {
  const scores = new Map<HTMLElement, number>();
  const add = (el: HTMLElement | null | undefined, v: number) => {
    if (el && el.tagName) scores.set(el, (scores.get(el) ?? 0) + v);
  };
  // 段落型正文：分数记到段落的父级与祖父级
  for (const p of root.querySelectorAll("p")) {
    const len = textLen(p);
    if (len < 15) continue;
    const parent = p.parentNode as HTMLElement | null;
    add(parent, len);
    add(parent?.parentNode as HTMLElement | null, len / 2);
  }
  // 用 <br> 分段的老式正文（不少政府站）：文字直接挂在容器下面
  for (const el of root.querySelectorAll("div, td")) {
    if (el.querySelectorAll("br").length < 3) continue;
    const len = directTextLen(el);
    if (len >= 60) add(el, len);
  }
  let best: HTMLElement | null = null;
  let bestScore = 0;
  for (const [el, score] of scores) {
    const adjusted = score * (1 - Math.min(linkDensity(el), 0.9));
    if (adjusted > bestScore) {
      best = el;
      bestScore = adjusted;
    }
  }
  return best;
}

function toLines(el: HTMLElement): string {
  const lines = el.structuredText
    .split(/\n+/)
    .map((l) => decodeEntities(l).replace(/[ \t 　]+/g, " ").trim())
    .filter((l) => l && !NOISE_LINE_RE.test(l));
  const out: string[] = [];
  for (const l of lines) if (out[out.length - 1] !== l) out.push(l);
  return out.join("\n").slice(0, CONTENT_MAX);
}

function dateNearContent(root: HTMLElement): string | null {
  for (const el of root.querySelectorAll("time[datetime]")) {
    const d = parseMetaDate(el.getAttribute("datetime") ?? "");
    if (d) return d;
  }
  for (const el of root.querySelectorAll("[class], [id]")) {
    const attr = `${el.getAttribute("class") ?? ""} ${el.getAttribute("id") ?? ""}`;
    if (!/(time|date|pub|info|source|meta)/i.test(attr)) continue;
    const t = el.text;
    if (t.length > 200) continue;
    const d = parseCnDateTime(t);
    if (d) return d;
  }
  return null;
}

/**
 * 微信公众号文章：公众号名称和发布时间写在页面脚本的变量里（页面上的 #publish_time 要等脚本填），
 * og:site_name 只是笼统的「微信公众平台」。
 */
function wechatMeta(html: string, root: HTMLElement): { siteName: string | null; publishedAt: string | null } | null {
  if (!/id=["']js_content["']/.test(html)) return null;
  const nick =
    html.match(/var\s+nickname\s*=\s*(?:htmlDecode\()?\s*["']([^"'\n]{1,60})["']/)?.[1] ??
    root.querySelector("#js_name")?.text ??
    root.querySelector(".profile_nickname")?.text ??
    "";
  const ts = html.match(/var\s+ct\s*=\s*["']?(\d{10})["']?/)?.[1] ?? html.match(/create_time["']?\s*[:=]\s*["']?(\d{10})/)?.[1];
  return { siteName: cleanText(nick, 60) || null, publishedAt: ts ? new Date(Number(ts) * 1000).toISOString() : null };
}

export function extractArticle(html: string): Article {
  const root = parse(html, { comment: false, blockTextElements: { script: false, style: false, noscript: false, pre: true } });
  const title =
    meta(root, ["og:title", "twitter:title"]) ||
    cleanText(root.querySelector("title")?.text ?? "", 200) ||
    cleanText(root.querySelector("h1")?.text ?? "", 200);
  const description = cleanText(meta(root, ["og:description", "description", "twitter:description"]), 400);
  const wx = wechatMeta(html, root);
  const siteName = wx?.siteName || meta(root, ["og:site_name", "application-name", "SiteName", "sitename"]) || null;
  const author = meta(root, ["author", "article:author", "Author"]) || null;
  const publishedAt =
    wx?.publishedAt ??
    parseMetaDate(meta(root, ["article:published_time", "og:release_date", "publishdate", "PubDate", "pubdate", "publish_date", "publishtime", "datePublished", "weibo:article:create_at"])) ??
    dateNearContent(root);

  const body = root.querySelector("body") ?? root;
  stripNoise(body);
  const node = byKnownSelector(body) ?? byScore(body);
  let content = node ? toLines(node) : "";
  if (content.replace(/\s+/g, "").length < MIN_CONTENT) content = "";
  return { title, content, description, siteName, author, publishedAt };
}
