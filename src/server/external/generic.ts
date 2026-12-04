import { pickStr, safeUrl, type ExternalHit, type ExternalProvider } from "./types.ts";
import { extractHtmlList, feedToRawItems } from "../radar/extract.ts";

/**
 * 配置式插件：只吃普通 JSON API，不执行任何用户提供的代码。
 *
 * config 形如：
 * {
 *   "url": "https://example.com/api/search?q={{query}}",
 *   "method": "GET",
 *   "headers": { "authorization": "Bearer XXX" },
 *   "listPath": "data.list",
 *   "fieldMap": { "title": "name", "url": "link", "extractCode": "pwd" }
 * }
 *
 * 不给 listPath 时自动找响应里第一个「对象数组」，覆盖大多数搜索接口。
 * headers 里填的 token 会原样发给配置的域名，管理面板必须提示这一点。
 *
 * 也支持两种非 JSON 格式（format 字段）：
 *   - "rss"：url 返回 RSS/Atom（例如 RSSHub 里带关键词参数的路由）；
 *   - "html"：url 返回网页，用 CSS 选择器抽列表：itemSelector（必填）、titleSelector、linkSelector、
 *     summarySelector、timeSelector、timeAttr、imageSelector。
 */
type GenericSpec = {
  format?: "json" | "rss" | "html";
  itemSelector?: string;
  titleSelector?: string;
  linkSelector?: string;
  summarySelector?: string;
  timeSelector?: string;
  timeAttr?: string;
  imageSelector?: string;
  url?: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  listPath?: string;
  fieldMap?: Record<string, string>;
  limit?: number;
};

const MAX_LIMIT = 50;

function dig(obj: unknown, path: string): unknown {
  let cur: unknown = obj;
  for (const seg of path.split(".")) {
    if (cur === null || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[seg];
  }
  return cur;
}

/** 兜底：广度优先找第一层「至少含一个对象的数组」 */
function firstArray(obj: unknown, depth = 0): unknown[] | null {
  if (depth > 4 || obj === null || typeof obj !== "object") return null;
  if (Array.isArray(obj)) return obj.some((x) => x && typeof x === "object" && !Array.isArray(x)) ? obj : null;
  for (const v of Object.values(obj as Record<string, unknown>)) {
    const hit = firstArray(v, depth + 1);
    if (hit) return hit;
  }
  return null;
}

function fill(template: string, query: string): string {
  return template.replace(/\{\{query\}\}/g, encodeURIComponent(query));
}

export function createGenericProvider(row: {
  id: string;
  label: string;
  timeoutMs: number;
  config: Record<string, unknown>;
}): ExternalProvider {
  return {
    id: row.id,
    label: row.label,
    async search(ctx) {
      const spec = row.config as GenericSpec;
      const urlTemplate = pickStr(spec.url, 2048);
      if (!urlTemplate) throw new Error("未配置请求地址");
      const url = fill(urlTemplate, ctx.query);
      const outer = safeUrl(url);
      if (!outer) throw new Error("请求地址必须是 http(s)");

      const method = (pickStr(spec.method, 8) || "GET").toUpperCase();
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(spec.headers ?? {})) {
        const name = pickStr(k, 64).toLowerCase();
        if (!name || name === "host" || name === "content-length") continue;
        headers[name] = pickStr(v, 2048);
      }
      const body = method === "GET" ? undefined : fill(pickStr(spec.body, 4096) || `q=${encodeURIComponent(ctx.query)}`, ctx.query);
      if (body && !headers["content-type"]) headers["content-type"] = "application/x-www-form-urlencoded";

      const res = await ctx.http.raw(outer, { method, headers, body, timeoutMs: ctx.timeoutMs });
      if (res.status >= 400) throw new Error(`HTTP ${res.status}`);
      const format = spec.format === "rss" || spec.format === "html" ? spec.format : "json";
      if (format !== "json") {
        const limit = Math.min(Math.max(Number(spec.limit ?? ctx.limit) || ctx.limit, 1), MAX_LIMIT, ctx.limit);
        const raws = format === "rss"
          ? feedToRawItems(res.body, { limit, baseUrl: res.url || outer })
          : extractHtmlList(res.body, {
              itemSelector: pickStr(spec.itemSelector, 200),
              titleSelector: pickStr(spec.titleSelector, 200) || undefined,
              linkSelector: pickStr(spec.linkSelector, 200) || undefined,
              summarySelector: pickStr(spec.summarySelector, 200) || undefined,
              timeSelector: pickStr(spec.timeSelector, 200) || undefined,
              timeAttr: pickStr(spec.timeAttr, 40) || undefined,
              imageSelector: pickStr(spec.imageSelector, 200) || undefined,
              limit,
            }, res.url || outer);
        return raws.map((r): ExternalHit => ({
          title: r.title,
          url: r.url,
          summary: r.summary ?? null,
          imageUrl: r.imageUrl ?? null,
          publishedAt: r.publishedAt ?? null,
          provider: row.id,
          providerLabel: row.label,
        }));
      }
      let data: unknown;
      try {
        data = JSON.parse(res.body);
      } catch {
        throw new Error("响应不是 JSON（HTML 页面需要写代码插件）");
      }

      const listPath = pickStr(spec.listPath, 200);
      const list = listPath ? dig(data, listPath) : firstArray(data);
      if (!Array.isArray(list)) throw new Error(listPath ? `listPath "${listPath}" 不是数组` : "没在响应里找到结果数组");

      const map = spec.fieldMap ?? {};
      const perLimit = Math.min(Math.max(Number(spec.limit ?? ctx.limit) || ctx.limit, 1), MAX_LIMIT);
      /** 取字段：支持点路径；含 {…} 时当模板拼接（archive.org/steam/hf 这类没有现成 URL 的接口全靠它）；数组取首项。 */
      const take = (item: Record<string, unknown>, field: string): unknown => {
        const spec2 = pickStr(map[field], 200);
        if (!spec2) return undefined;
        if (spec2.includes("{")) {
          const glued = spec2.replace(/\{([^}]+)\}/g, (_m, path: string) => {
            const v = dig(item, path.trim());
            return v == null ? "" : String(Array.isArray(v) ? v[0] : v);
          });
          return field === "url" ? glued : pickStr(glued, 400);
        }
        const v = dig(item, spec2);
        return Array.isArray(v) ? v[0] : v;
      };
      const out: ExternalHit[] = [];
      const seen = new Set<string>();
      for (const raw of list) {
        if (out.length >= Math.min(perLimit, ctx.limit)) break;
        if (!raw || typeof raw !== "object") continue;
        const item = raw as Record<string, unknown>;
        const title = pickStr(take(item, "title"), 200);
        const itemUrl = safeUrl(take(item, "url"));
        if (!title || !itemUrl || seen.has(itemUrl)) continue;
        seen.add(itemUrl);
        const field = (name: string) => pickStr(take(item, name), 400);
        const tags = take(item, "tags");
        out.push({
          title,
          url: itemUrl,
          summary: field("summary") || null,
          imageUrl: safeUrl(take(item, "imageUrl")) || null,
          publishedAt: field("publishedAt") || null,
          extractCode: field("extractCode") || null,
          size: field("size") || null,
          tags: Array.isArray(tags) ? tags.map((t) => pickStr(t, 24)).filter(Boolean).slice(0, 6) : undefined,
          provider: row.id,
          providerLabel: row.label,
        });
      }
      return out;
    },
  };
}

export type { GenericSpec };
