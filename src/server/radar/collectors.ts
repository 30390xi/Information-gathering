/**
 * 自定义网页源（CSS 选择器）与 JSON 接口源：没有 RSS 的站点也能被监控。
 * 两者都是被动采集（按源的间隔定时抓），结果走通用入库管线后交给信息雷达实时匹配。
 */
import type { Collector, CollectContext, RawItem } from "../collectors/types.ts";
import { rssCollector } from "../collectors/rss.ts";
import { flaresolverrGet, hasFlare } from "../flaresolverr.ts";
import { createHttp, type HttpClient } from "../http.ts";
import { config } from "../config.ts";
import { extractHtmlList, extractJsonList, type HtmlListSpec, type JsonListSpec } from "./extract.ts";
import { assertFetchableUrl } from "./urlguard.ts";

type HtmlSourceConfig = HtmlListSpec & { url: string; via?: "direct" | "flaresolverr"; headers?: Record<string, string> };
type JsonSourceConfig = JsonListSpec & { url: string; method?: string; headers?: Record<string, string>; body?: string };

function cleanHeaders(input: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!input || typeof input !== "object" || Array.isArray(input)) return out;
  for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
    const name = String(k).trim().toLowerCase();
    if (!name || name === "host" || name === "content-length" || typeof v !== "string") continue;
    out[name] = v.slice(0, 2048);
  }
  return out;
}

async function fetchText(ctx: { http: HttpClient }, url: string, opts: { via?: string; headers?: Record<string, string>; method?: string; body?: string } = {}): Promise<{ body: string; url: string }> {
  await assertFetchableUrl(url);
  if (opts.via === "flaresolverr") {
    if (!hasFlare()) throw new Error("未配置 FLARESOLVERR_URL，无法过盾");
    const res = await flaresolverrGet(url);
    if (res.status !== 200) throw new Error("HTTP " + res.status);
    return { body: res.body, url };
  }
  const res = await ctx.http.text(url, { headers: opts.headers, method: opts.method, body: opts.body });
  if (res.status >= 400) throw new Error("HTTP " + res.status);
  return { body: res.body, url: res.url || url };
}

export const htmlCollector: Collector = {
  kind: "html",
  label: "网页列表（CSS 选择器）",
  async collect(ctx) {
    const cfg = ctx.config as unknown as HtmlSourceConfig;
    if (!cfg.url) throw new Error("未配置网页地址 url");
    const page = await fetchText(ctx, cfg.url, { via: cfg.via, headers: cleanHeaders(cfg.headers) });
    const items = extractHtmlList(page.body, { ...cfg, limit: Math.min(cfg.limit ?? 30, ctx.maxItems) }, page.url);
    return { items, cursor: null, degraded: items.length ? null : "选择器没有匹配到任何条目（页面改版或需要登录/过盾）" };
  },
};

export const jsonCollector: Collector = {
  kind: "json",
  label: "JSON 接口",
  async collect(ctx) {
    const cfg = ctx.config as unknown as JsonSourceConfig;
    if (!cfg.url) throw new Error("未配置接口地址 url");
    const method = (cfg.method ?? "GET").toUpperCase();
    const headers = { accept: "application/json", ...cleanHeaders(cfg.headers) };
    const res = await fetchText(ctx, cfg.url, { headers, method, body: method === "GET" ? undefined : cfg.body });
    let data: unknown;
    try {
      data = JSON.parse(res.body);
    } catch {
      throw new Error("响应不是 JSON");
    }
    const items = extractJsonList(data, { ...cfg, limit: Math.min(cfg.limit ?? 30, ctx.maxItems) }, res.url);
    return { items, cursor: null, degraded: items.length ? null : "接口没有返回可用条目" };
  },
};

const TESTABLE: Record<string, Collector> = { html: htmlCollector, json: jsonCollector, rss: rssCollector };

/** 试抓一次（不入库）：添加信息源前确认选择器/字段映射真的能抽出内容。 */
export async function testSourceConfig(kind: string, cfg: Record<string, unknown>): Promise<{ ok: boolean; items: RawItem[]; error?: string; degraded?: string | null; elapsedMs: number }> {
  const collector = TESTABLE[kind];
  const t0 = Date.now();
  if (!collector) return { ok: false, items: [], error: `不支持试抓的类型：${kind}`, elapsedMs: 0 };
  if (kind === "rss") {
    const feeds = Array.isArray(cfg.feeds) ? (cfg.feeds as { url?: unknown }[]) : [];
    for (const f of feeds) {
      try {
        await assertFetchableUrl(String(f.url ?? ""));
      } catch (err) {
        return { ok: false, items: [], error: err instanceof Error ? err.message : String(err), elapsedMs: Date.now() - t0 };
      }
    }
  }
  const ctx: CollectContext = {
    sourceId: "radar-test",
    config: cfg,
    cursor: null,
    maxItems: 20,
    http: createHttp({ proxy: config.httpsProxy || config.httpProxy, timeoutMs: Math.min(config.fetchTimeoutMs, 20_000), gapMs: 0 }),
    log: () => undefined,
  };
  try {
    const res = await collector.collect(ctx);
    return { ok: res.items.length > 0, items: res.items.slice(0, 20), degraded: res.degraded ?? null, elapsedMs: Date.now() - t0 };
  } catch (err) {
    return { ok: false, items: [], error: err instanceof Error ? err.message : String(err), elapsedMs: Date.now() - t0 };
  }
}
