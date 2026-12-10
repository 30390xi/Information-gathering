/**
 * 正文抓取：新闻类内容命中项目后，抓详情页抽正文，给关键词复核与 AI 研判用。
 *
 * 先直连抓取（同一站点间隔 2.5 秒）；被拦截或抽不出正文时，若设置里开启了兜底且配置了
 * DeepSeek 密钥，改用 DeepSeek Fetch API（按次计费，每千次约 0.75 美元）。
 */
import { all, get, run, tx } from "../db.ts";
import { extractArticle } from "../lib/article.ts";
import { hostKeyOf } from "../lib/pool.ts";
import { assertFetchableUrl } from "../lib/urlguard.ts";
import { deepseekKeyFromAi, getCollectSettings } from "../settings.ts";
import { fetchDeepseek } from "./search/deepseek.ts";
import { hostScheduler, throttled } from "./search/index.ts";
import { saveItemContent, syncMentionTimes, type ItemRow } from "./store.ts";

export type FetchedArticle = { content: string; publishedAt: string | null; siteName: string | null; via: "direct" | "deepseek" };

const MIN_CONTENT = 80;

export type ArticleFetcher = (url: string) => Promise<FetchedArticle | null>;
let override: ArticleFetcher | null = null;
/** 测试用 */
export function setArticleFetcherForTest(fn: ArticleFetcher | null): void {
  override = fn;
}

/**
 * allowPrivate：管理员自己配置的订阅源可以按 ALLOW_PRIVATE_URLS 访问内网；
 * 来自搜索结果或外部推送的链接一律只抓公网地址，防止被利用来访问内网。
 */
export async function fetchArticle(url: string, opts: { allowPrivate?: boolean } = {}): Promise<FetchedArticle | null> {
  if (override) return override(url);
  try {
    await assertFetchableUrl(url, opts.allowPrivate ?? false);
  } catch (err) {
    console.warn(`[content] 跳过 ${url.slice(0, 120)}：${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
  let directError = "";
  try {
    const res = await throttled(hostKeyOf(url, "unknown"), 2_500).text(url);
    if (res.status === 200) {
      const a = extractArticle(res.body);
      if (a.content.length >= MIN_CONTENT) return { content: a.content, publishedAt: a.publishedAt, siteName: a.siteName, via: "direct" };
      directError = "抽不出正文";
    } else {
      directError = `HTTP ${res.status}`;
    }
  } catch (err) {
    directError = err instanceof Error ? err.message : String(err);
  }
  const key = getCollectSettings().fetchFallback ? deepseekKeyFromAi() : "";
  if (key) {
    try {
      const page = await hostScheduler.run("api.deepseek.com#fetch", 600, () => fetchDeepseek(key, url));
      if (page.content.length >= MIN_CONTENT) return { content: page.content, publishedAt: null, siteName: null, via: "deepseek" };
    } catch (err) {
      directError += `；DeepSeek 兜底失败：${err instanceof Error ? err.message : String(err)}`;
    }
  }
  if (directError) console.warn(`[content] ${url.slice(0, 120)} ${directError.slice(0, 160)}`);
  return null;
}

/* ------------------------------------------------------------------ *
 * 手动补录用：抓一个网页的标题、正文、来源和发布时间
 * ------------------------------------------------------------------ */

export type PagePreview = {
  title: string;
  content: string;
  siteName: string | null;
  author: string | null;
  publishedAt: string | null;
  /** 正文从哪来：直连抓取 / DeepSeek 兜底；没抓到正文为 null */
  via: "direct" | "deepseek" | null;
  /** 没抓到正文的原因 */
  error: string | null;
};

let previewOverride: ((url: string) => Promise<PagePreview>) | null = null;

export function setPagePreviewForTest(fn: ((url: string) => Promise<PagePreview>) | null): void {
  previewOverride = fn;
}

/** 和正文抓取同一套：同一网站间隔 2.5 秒、不访问内网地址、抓不到时按设置用 DeepSeek 兜底；没有正文时也尽量给出标题 */
export async function fetchPagePreview(url: string): Promise<PagePreview> {
  if (previewOverride) return previewOverride(url);
  await assertFetchableUrl(url, false);
  let page: ReturnType<typeof extractArticle> | null = null;
  let error: string | null = null;
  try {
    const res = await throttled(hostKeyOf(url, "unknown"), 2_500).text(url);
    if (res.status === 200) page = extractArticle(res.body);
    else error = `网站返回 HTTP ${res.status}`;
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
  }
  const base = { title: page?.title ?? "", siteName: page?.siteName ?? null, author: page?.author ?? null, publishedAt: page?.publishedAt ?? null };
  if (page && page.content.length >= MIN_CONTENT) return { ...base, content: page.content, via: "direct", error: null };
  if (page && !error) error = "页面里抽不出正文（可能要登录，或正文是脚本加载的）";
  const key = getCollectSettings().fetchFallback ? deepseekKeyFromAi() : "";
  if (key) {
    try {
      const d = await hostScheduler.run("api.deepseek.com#fetch", 600, () => fetchDeepseek(key, url));
      if (d.content.length >= MIN_CONTENT) return { ...base, title: base.title || d.title, content: d.content, via: "deepseek", error: null };
    } catch (err) {
      error = `${error ?? "抓取失败"}；DeepSeek 兜底也没抓到：${err instanceof Error ? err.message : String(err)}`;
    }
  }
  return { ...base, content: page?.content ?? "", via: null, error: error ?? "抓取失败" };
}

export function saveArticle(itemId: number, a: FetchedArticle): void {
  tx(() => {
    run(
      `UPDATE items SET content_status = 'ok', content_attempts = content_attempts + 1,
         published_at = COALESCE(published_at, ?), site_name = COALESCE(site_name, ?), tags_v = 0 WHERE id = ?`,
      a.publishedAt, a.siteName, itemId,
    );
    saveItemContent(itemId, a.content);
  });
  syncMentionTimes(itemId);
}

let draining = false;

/** 处理排队的正文抓取，返回本轮处理条数。抓到正文后调用 onFetched（用于重新匹配其它项目）。 */
export async function drainContentQueue(onFetched: (itemId: number) => void, max = 12): Promise<number> {
  if (draining) return 0;
  draining = true;
  try {
    const rows = all<Pick<ItemRow, "id" | "url" | "content_attempts">>(
      "SELECT id, url, content_attempts FROM items WHERE content_status = 'pending' ORDER BY id DESC LIMIT ?",
      max,
    );
    await Promise.all(
      rows.map(async (r) => {
        const a = await fetchArticle(r.url).catch(() => null);
        if (a) {
          saveArticle(r.id, a);
          onFetched(r.id);
          return;
        }
        // 失败两次就放弃，AI 用标题和摘要研判
        run(
          `UPDATE items SET content_attempts = content_attempts + 1,
             content_status = CASE WHEN content_attempts + 1 >= 2 THEN 'failed' ELSE 'pending' END WHERE id = ?`,
          r.id,
        );
      }),
    );
    return rows.length;
  } finally {
    draining = false;
  }
}

export function pendingContentCount(): number {
  return get<{ n: number }>("SELECT COUNT(*) AS n FROM items WHERE content_status = 'pending'")?.n ?? 0;
}
