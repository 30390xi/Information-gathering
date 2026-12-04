/**
 * 「自定义搜索接口」与订阅型信息源（RSS / 网页栏目 / JSON 列表）的抓取。
 * 两者共用 extract.ts 的抽取逻辑；区别只是搜索接口的地址里带 {{query}}。
 */
import type { HttpClient } from "../lib/http.ts";
import { assertFetchableUrl } from "../lib/urlguard.ts";
import { extractHtmlList, extractJsonList, feedToRawItems, fillTemplate, type HtmlListSpec, type JsonField } from "./extract.ts";
import type { RawItem, SearchOptions } from "./types.ts";

export type ListConfig = Partial<HtmlListSpec> & {
  url: string;
  method?: "GET" | "POST";
  headers?: Record<string, string>;
  body?: string;
  /** 响应格式；订阅源由类型决定，自定义搜索接口在这里选 */
  format?: "json" | "html" | "rss";
  listPath?: string;
  fieldMap?: Partial<Record<JsonField, string>>;
};

export function cleanHeaders(input: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!input || typeof input !== "object" || Array.isArray(input)) return out;
  for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
    const name = String(k).trim().toLowerCase();
    if (!name || name === "host" || name === "content-length" || typeof v !== "string") continue;
    out[name] = v.slice(0, 4096);
  }
  return out;
}

async function fetchList(http: HttpClient, cfg: ListConfig, format: "json" | "html" | "rss", url: string, body: string | undefined, limit: number): Promise<RawItem[]> {
  await assertFetchableUrl(url);
  const method = cfg.method === "POST" ? "POST" : "GET";
  const headers = cleanHeaders(cfg.headers);
  if (format === "json") headers.accept ??= "application/json";
  if (method === "POST" && body && !headers["content-type"]) headers["content-type"] = /^\s*[[{]/.test(body) ? "application/json" : "application/x-www-form-urlencoded";
  const res = await http.text(url, { method, headers, body: method === "POST" ? body : undefined });
  if (res.status >= 400) throw new Error(`HTTP ${res.status}`);
  const base = res.url || url;
  if (format === "rss") return feedToRawItems(res.body, { limit, baseUrl: base });
  if (format === "html") {
    if (!cfg.itemSelector) throw new Error("缺少条目选择器");
    return extractHtmlList(res.body, { ...(cfg as HtmlListSpec), limit }, base);
  }
  let data: unknown;
  try {
    data = JSON.parse(res.body);
  } catch {
    throw new Error("响应不是 JSON：" + res.body.slice(0, 80));
  }
  return extractJsonList(data, { listPath: cfg.listPath, fieldMap: cfg.fieldMap ?? {}, limit }, base);
}

/** 自定义搜索接口：地址 / 请求体里的 {{query}} 换成搜索词。 */
export async function searchApi(http: HttpClient, cfg: ListConfig, opts: SearchOptions): Promise<RawItem[]> {
  if (!cfg.url || !/\{\{\s*query(_raw|_json)?\s*\}\}/.test(cfg.url + (cfg.body ?? ""))) {
    throw new Error("接口地址或请求体里需要包含 {{query}}");
  }
  const url = fillTemplate(cfg.url, opts.query);
  const body = cfg.body ? fillTemplate(cfg.body, opts.query) : undefined;
  const items = await fetchList(http, cfg, cfg.format ?? "json", url, body, opts.limit);
  opts.log(`自定义接口「${opts.query}」${items.length} 条`);
  return items;
}

/** 订阅源：抓栏目页 / RSS / JSON 列表的最新内容。 */
export async function fetchFeed(http: HttpClient, type: "rss" | "html" | "json", cfg: ListConfig, limit: number): Promise<RawItem[]> {
  if (!cfg.url) throw new Error("未填写地址");
  return fetchList(http, cfg, type, cfg.url, cfg.body, limit);
}
