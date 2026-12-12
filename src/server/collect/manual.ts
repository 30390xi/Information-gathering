/**
 * 手动补录：采集源没抓到的重要帖子、公众号文章，在后台粘贴链接（自动抓标题和正文），或直接贴标题、正文，
 * 录入指定项目，和自动采集的一样交给 AI 研判，进看板和统计。
 *
 *   - 有链接的按链接去重：库里已有这篇内容就直接收进项目，在回收站里的会恢复；没有链接的每次都是新内容。
 *   - 手动补录是人判断过的，不看排除词、限定词和黑名单。
 */
import { all, get, nowIso, run, tx } from "../db.ts";
import { CONTENT_MAX } from "../lib/article.ts";
import { cleanText, urlKey } from "../lib/normalize.ts";
import { isPlatform, type Platform } from "../../shared/types.ts";
import { fetchPagePreview } from "./content.ts";
import { platformOfUrl } from "./search/deepseek.ts";
import { matchRule } from "./matcher.ts";
import { getProject, ruleFor } from "./projects.ts";
import { kickWorkers } from "./runner.ts";
import { tagItems } from "../tibet/enrich.ts";
import { getSource } from "./sources.ts";
import { createMention, insertItemWithoutUrl, saveItemContent, upsertItem, type ItemWithContent } from "./store.ts";

export const MANUAL_SOURCE_ID = "manual";

/** 按链接猜平台（界面上可以改）：和 DeepSeek 搜索结果用同一套规则，认不出的按新闻 */
export function guessPlatform(url: string): Platform {
  return platformOfUrl(url);
}

/** 像网站名的标题后缀：以「网、报、频道……」结尾，或是常见门户 */
const SITE_TAIL = /^(?:[\p{L}\p{N}·]{1,12}(?:网|报|新闻|频道|在线|客户端|官网|电视台|之声|号)|网易|新浪|搜狐|腾讯|凤凰|澎湃|界面|百家号|今日头条)$/u;

/**
 * 去掉网页标题末尾的网站名：「满坡葡萄兴古寨 _光明网」「标题_四川频道_人民网」→ 标题。
 * 只去像网站名的那段（或者和来源名称一样），「九寨沟 - 冬季开放公告」这种不动。
 */
export function cleanFetchedTitle(title: string, siteName: string | null): string {
  let t = title.trim();
  for (let i = 0; i < 2; i += 1) {
    const m = t.match(/^(.{4,}?)\s*[_|｜\-—–]\s*([^_|｜\-—–]{1,20})$/u);
    if (!m) break;
    const tail = m[2]!.trim();
    if (!((siteName && tail === siteName.trim()) || SITE_TAIL.test(tail))) break;
    t = m[1]!.trim();
  }
  return t;
}

export type ManualExisting = { mentionId: number; projectId: number; projectName: string; deleted: boolean };

export type ManualDraft = {
  url: string;
  title: string;
  content: string;
  author: string | null;
  siteName: string | null;
  publishedAt: string | null;
  platform: Platform;
  /** 正文从哪来；没抓到正文为 null，这时 error 说明原因 */
  fetched: "direct" | "deepseek" | null;
  error: string | null;
  /** 这篇内容已经收录在哪些项目里 */
  existing: ManualExisting[];
};

function cleanUrl(raw: unknown): string {
  const url = String(raw ?? "").trim().replace(/#.*$/, "");
  if (url && !/^https?:\/\/[^\s/]+\.[^\s]+$/i.test(url)) throw new Error("链接要以 http:// 或 https:// 开头，例如 https://mp.weixin.qq.com/s/…");
  return url;
}

function existingMentions(url: string): ManualExisting[] {
  const item = get<{ id: number }>("SELECT id FROM items WHERE url_key = ?", urlKey(url));
  if (!item) return [];
  return all<{ id: number; project_id: number; name: string; deleted_at: string | null }>(
    "SELECT m.id, m.project_id, p.name, m.deleted_at FROM mentions m JOIN projects p ON p.id = m.project_id WHERE m.item_id = ? ORDER BY m.id",
    item.id,
  ).map((r) => ({ mentionId: r.id, projectId: r.project_id, projectName: r.name, deleted: r.deleted_at !== null }));
}

/** 服务器打不开、要登录才能看的页面：不去抓（抓回来的是登录页或「页面不存在」），直接请人复制 */
function loginOnly(url: string): { siteName: string; error: string } | null {
  const host = new URL(url).hostname.toLowerCase();
  if (host === "tousu.sina.com.cn" || host === "tousu.sina.cn") return { siteName: "黑猫投诉", error: "黑猫投诉的页面要登录才能看，服务器抓不到" };
  return null;
}

/** 粘贴链接后：抓标题、正文、来源、发布时间给人确认，顺便看看是不是已经收录过 */
export async function previewManual(rawUrl: unknown): Promise<ManualDraft> {
  const url = cleanUrl(rawUrl);
  if (!url) throw new Error("请粘贴链接");
  const login = loginOnly(url);
  const page = login
    ? { title: "", content: "", author: null, siteName: login.siteName, publishedAt: null, via: null, error: login.error }
    : await fetchPagePreview(url);
  return {
    url,
    title: cleanFetchedTitle(page.title, page.siteName),
    content: page.content,
    author: page.author,
    siteName: page.siteName,
    publishedAt: page.publishedAt,
    platform: guessPlatform(url),
    fetched: page.via,
    error: page.error,
    existing: existingMentions(url),
  };
}

export type ManualResult = { mentionId: number; created: boolean; restored: boolean };

/** 录入指定项目；已经收录过的不重复收（在回收站里的恢复） */
export function createManualMention(raw: Record<string, unknown>): ManualResult {
  const project = getProject(Number(raw.projectId));
  if (!project) throw new Error("请选择要补录到哪个项目");
  const str = (k: string) => (typeof raw[k] === "string" ? (raw[k] as string) : "");
  const url = cleanUrl(raw.url);
  const title = cleanText(str("title"), 200);
  if (!title) throw new Error("请填写标题");
  const content = str("content").trim().slice(0, CONTENT_MAX);
  let publishedAt = nowIso();
  if (str("publishedAt")) {
    const t = Date.parse(str("publishedAt"));
    if (Number.isNaN(t)) throw new Error("发布时间格式不对");
    if (t > Date.now() + 10 * 60_000) throw new Error("发布时间不能晚于现在");
    publishedAt = new Date(t).toISOString();
  }
  const platform: Platform = isPlatform(raw.platform) ? raw.platform : url ? guessPlatform(url) : "other";
  const fields = {
    title,
    content,
    // 列表里显示的摘要：没单独填就取正文开头
    summary: cleanText(str("summary") || content, 300),
    author: cleanText(str("author"), 80) || null,
    siteName: cleanText(str("siteName"), 60) || null,
    publishedAt,
    platform,
  };
  const source = getSource(MANUAL_SOURCE_ID) ?? { id: MANUAL_SOURCE_ID, platform: "other" as Platform };

  const result = tx((): ManualResult => {
    let item: ItemWithContent;
    if (url) {
      const up = upsertItem({ url, ...fields }, source);
      if (!up) throw new Error("链接无效");
      item = up.item;
      // 人贴的正文再短也要存（自动采集时不到 80 字的不存）；库里已有的更短时也换成贴的这份
      if (content && content.length > item.content.length) {
        saveItemContent(item.id, content);
        run("UPDATE items SET content_status = 'ok' WHERE id = ?", item.id);
        item = { ...item, content, content_status: "ok" };
      }
    } else {
      item = insertItemWithoutUrl(fields, source);
    }
    const existing = get<{ id: number; deleted_at: string | null }>("SELECT id, deleted_at FROM mentions WHERE project_id = ? AND item_id = ?", project.id, item.id);
    if (existing) {
      if (existing.deleted_at === null) return { mentionId: existing.id, created: false, restored: false };
      run("UPDATE mentions SET deleted_at = NULL, updated_at = ? WHERE id = ?", nowIso(), existing.id);
      return { mentionId: existing.id, created: false, restored: true };
    }
    // 记下命中了哪些主体词（详情里高亮用）；没命中也照样收录
    const terms = matchRule(ruleFor(project), { title: item.title, summary: item.summary, content: item.content })?.terms ?? [];
    const id = createMention(project, item, { via: "manual", query: null, terms });
    if (!id) throw new Error("补录失败，请重试");
    return { mentionId: id, created: true, restored: false };
  });
  // 标注地市、发布媒体、体裁
  const itemId = get<{ item_id: number }>("SELECT item_id FROM mentions WHERE id = ?", result.mentionId)?.item_id;
  if (itemId) tagItems([itemId]);
  // 唤醒 AI 研判队列，几秒到一分钟内出分
  kickWorkers();
  return result;
}
