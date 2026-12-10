/**
 * 数字报（报纸电子版）：按日期逐版读取，原文链接就是报社官网上的版面稿件，可核验、可补采历史。
 *
 * 人民日报、经济日报等用的是同一套电子版系统（方正），地址规律相同：
 *   版面   {base}layout/YYYYMM/DD/node_01.html   （node_02、node_03…… 是后面各版）
 *   稿件   {base}content/YYYYMM/DD/content_NNN.html
 *   人民日报 base = http://paper.people.com.cn/rmrb/pc/      经济日报 base = http://paper.ce.cn/pc/
 * 稿件页：标题在 h1（人民日报，引题 h3、副题 h2）或 .detail-title h2（经济日报），正文在 <founder-content> / #ozoom。
 *
 * 一天的报纸十几到二十几版、一两百篇稿件，每篇都要打开正文才知道有没有写到西藏；
 * 默认只保留写到西藏地名的稿件（tibetOnly），同一网站请求间隔 1 秒以上。
 */
import { parse, type HTMLElement } from "node-html-parser";
import type { HttpClient } from "../lib/http.ts";
import { cleanText, decodeEntities } from "../lib/normalize.ts";
import { detectRegions } from "../tibet/regions.ts";
import type { RawItem } from "./types.ts";

export type PaperConfig = {
  /** 电子版地址（到 pc/ 为止），例如 http://paper.people.com.cn/rmrb/pc/ */
  baseUrl: string;
  /** 报纸名称，作为来源名称（发布媒体按它识别） */
  paperName: string;
  /** 只保留写到西藏地名的稿件（默认是） */
  tibetOnly?: boolean;
};

/** 常用数字报（添加信息源时的模板） */
export const PAPER_PRESETS: { name: string; baseUrl: string }[] = [
  { name: "人民日报", baseUrl: "http://paper.people.com.cn/rmrb/pc/" },
  { name: "经济日报", baseUrl: "http://paper.ce.cn/pc/" },
];

export function cleanPaperBase(raw: string): string {
  const v = raw.trim();
  if (!/^https?:\/\//i.test(v)) throw new Error("请填写电子版地址，例如 http://paper.people.com.cn/rmrb/pc/");
  // 用户可能直接粘贴某一版的地址：截到 layout/ 之前
  const cut = v.replace(/(layout|content)\/\d{6}\/\d{2}\/.*$/i, "").replace(/[?#].*$/, "");
  return cut.endsWith("/") ? cut : `${cut}/`;
}

function ymd(day: string): { ym: string; d: string } {
  const [y, m, d] = day.split("-");
  return { ym: `${y}${m}`, d: d! };
}

export function paperLayoutUrl(base: string, day: string, node = "node_01.html"): string {
  const { ym, d } = ymd(day);
  return `${base}layout/${ym}/${d}/${node}`;
}

/** 「01版：要闻」「第01版 要闻」→「01版：要闻」 */
export function normalizeSection(raw: string): string {
  const t = cleanText(raw, 40).replace(/\s+/g, " ");
  const m = /^第?\s*(\d{1,3})\s*版\s*[：:]?\s*(.*)$/.exec(t);
  if (!m) return t;
  return `${m[1]!.padStart(2, "0")}版${m[2] ? `：${m[2].trim()}` : ""}`;
}

export type PaperLayout = { pages: { url: string; name: string }[]; articles: { url: string; title: string }[]; pageName: string | null };

export function parsePaperLayout(html: string, pageUrl: string): PaperLayout {
  const root = parse(html, { comment: false, blockTextElements: { script: false, style: false, noscript: false } });
  const pages: PaperLayout["pages"] = [];
  const articles: PaperLayout["articles"] = [];
  const seenPage = new Set<string>();
  const seenArt = new Set<string>();
  let pageName: string | null = null;
  const self = pageUrl.split("/").pop() ?? "";
  for (const a of root.querySelectorAll("a[href]")) {
    const href = a.getAttribute("href") ?? "";
    const text = cleanText(a.text, 80);
    let abs: string;
    try {
      abs = new URL(href, pageUrl).toString();
    } catch {
      continue;
    }
    if (/\/layout\/\d{6}\/\d{2}\/node_\d+\.html?$/.test(abs) && /版/.test(text) && !/下一版|上一版/.test(text)) {
      if (!seenPage.has(abs)) {
        seenPage.add(abs);
        pages.push({ url: abs, name: normalizeSection(text) });
      }
      if (abs.endsWith(`/${self}`) && !pageName) pageName = normalizeSection(text);
    } else if (/\/content\/\d{6}\/\d{2}\/content_\d+\.html?$/.test(abs) && text) {
      if (!seenArt.has(abs)) {
        seenArt.add(abs);
        articles.push({ url: abs, title: text });
      }
    }
  }
  return { pages, articles, pageName };
}

function textLines(el: HTMLElement): string[] {
  const ps = el.querySelectorAll("p");
  const lines = (ps.length ? ps.map((p) => p.text) : el.text.split(/\n+/)).map((t) => decodeEntities(t).replace(/[\s　]+/g, " ").trim()).filter(Boolean);
  return lines;
}

const BYLINE_RE = /(本报记者|本报通讯员|本报评论员|本报特约评论员|新华社记者|本报特派记者|记者)[\s　]*([一-龥·]{2,4}(?:[\s　、]+[一-龥·]{2,4}){0,3})/;

export type PaperArticle = { title: string; kicker: string | null; subtitle: string | null; content: string; byline: string | null };

export function parsePaperArticle(html: string): PaperArticle | null {
  const root = parse(html, { comment: false, blockTextElements: { script: false, style: false, noscript: false } });
  const pick = (sel: string) => cleanText(root.querySelector(sel)?.text ?? "", 200) || null;
  const h1 = pick(".article h1") ?? pick("h1");
  const title = h1 ?? pick(".detail-title h2") ?? pick("h2");
  if (!title) return null;
  const kicker = h1 ? pick(".article h3") ?? pick("h3") : pick("#PreTitle");
  const subtitle = h1 ? pick(".article h2") ?? pick("h2") : pick("#SubTitle");
  const body = root.querySelector("founder-content") ?? root.querySelector("#ozoom") ?? root.querySelector("#articleContent");
  const lines = body ? textLines(body) : [];
  const content = lines.join("\n").slice(0, 50_000);
  const byline = lines.slice(0, 4).map((l) => BYLINE_RE.exec(l)?.[0]).find(Boolean)?.replace(/[\s\u3000]+/g, " ").trim() ?? pick("#Author");
  return { title, kicker: kicker && kicker !== title ? kicker : null, subtitle: subtitle && subtitle !== title ? subtitle : null, content, byline };
}

/** 写到西藏了吗（标题、正文里出现西藏地名） */
function mentionsTibet(title: string, content: string): boolean {
  return detectRegions({ title, content }).region !== null;
}

export type PaperDayResult = { items: RawItem[]; articles: number; pages: number };

/** 读一天的报纸：所有版面 → 所有稿件 → 正文；返回（写到西藏的）稿件 */
export async function fetchPaperDay(http: HttpClient, cfg: PaperConfig, day: string, log: (m: string) => void = () => undefined): Promise<PaperDayResult> {
  const base = cleanPaperBase(cfg.baseUrl);
  const first = paperLayoutUrl(base, day);
  const res = await http.text(first, { headers: { referer: base } });
  if (res.status === 404) return { items: [], articles: 0, pages: 0 };
  if (res.status !== 200) throw new Error(`${cfg.paperName} ${day} 版面打不开（HTTP ${res.status}）`);
  // 只跟随报社自己网站上的版面和稿件链接
  const host = new URL(base).hostname;
  const sameHost = (u: string) => {
    try {
      return new URL(u).hostname === host;
    } catch {
      return false;
    }
  };
  const restrict = (l: PaperLayout): PaperLayout => ({ ...l, pages: l.pages.filter((p) => sameHost(p.url)), articles: l.articles.filter((a) => sameHost(a.url)) });
  const firstLayout = restrict(parsePaperLayout(res.body, first));
  if (!firstLayout.pages.length && !firstLayout.articles.length) return { items: [], articles: 0, pages: 0 };
  const pages = firstLayout.pages.length ? firstLayout.pages : [{ url: first, name: firstLayout.pageName ?? "01版" }];
  const byArticle = new Map<string, { title: string; section: string }>();
  for (const page of pages) {
    let layout: PaperLayout = firstLayout;
    if (page.url !== first) {
      const r = await http.text(page.url, { headers: { referer: first } });
      if (r.status !== 200) {
        log(`${cfg.paperName} ${day} ${page.name} 打不开（HTTP ${r.status}）`);
        continue;
      }
      layout = restrict(parsePaperLayout(r.body, page.url));
    }
    for (const a of layout.articles) if (!byArticle.has(a.url)) byArticle.set(a.url, { title: a.title, section: page.name });
  }
  const items: RawItem[] = [];
  const publishedAt = new Date(`${day}T06:00:00+08:00`).toISOString();
  for (const [url, meta] of byArticle) {
    const r = await http.text(url, { headers: { referer: first } }).catch(() => null);
    if (!r || r.status !== 200) continue;
    const art = parsePaperArticle(r.body);
    const title = art?.title ?? meta.title;
    const content = art?.content ?? "";
    if (cfg.tibetOnly !== false && !mentionsTibet([art?.kicker, title, art?.subtitle].filter(Boolean).join(" "), content)) continue;
    items.push({
      url,
      title,
      summary: [art?.kicker, art?.subtitle].filter(Boolean).join(" ｜ ") || content.slice(0, 160),
      content,
      author: art?.byline ?? null,
      siteName: cfg.paperName,
      publishedAt,
      platform: "paper",
      section: meta.section,
      raw: { via: "paper", day, section: meta.section },
    });
  }
  log(`${cfg.paperName} ${day}：${pages.length} 个版面、${byArticle.size} 篇稿件，保留 ${items.length} 篇`);
  return { items, articles: byArticle.size, pages: pages.length };
}
