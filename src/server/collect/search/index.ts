/**
 * 搜索型信息源的统一入口。所有请求都经过同一个站点调度器：
 * 同一站点串行并保持间隔（360 新闻 4 秒、微博 6 秒……），不同站点并行。
 */
import { config } from "../../config.ts";
import { createHttp, type FetchOptions, type HttpClient } from "../../lib/http.ts";
import { HostScheduler, hostKeyOf } from "../../lib/pool.ts";
import { getCookieHeader, recordWeiboCollect } from "../../settings.ts";
import { searchApi, type ListConfig } from "../fetchers.ts";
import { deepseekKeyFor, type SourceRow } from "../sources.ts";
import type { RawItem } from "../types.ts";
import { searchBili } from "./bili.ts";
import { searchDeepseek, type DeepseekSearchConfig } from "./deepseek.ts";
import { searchSo360, type So360Config } from "./so360.ts";
import { searchWeibo } from "./weibo.ts";

export const hostScheduler = new HostScheduler(config.collectConcurrency);

let baseHttp: HttpClient | null = null;
export function http(): HttpClient {
  baseHttp ??= createHttp({ proxy: config.httpsProxy || config.httpProxy, timeoutMs: config.fetchTimeoutMs });
  return baseHttp;
}

/** 测试用：替换底层 HTTP 客户端 */
export function setHttpForTest(client: HttpClient | null): void {
  baseHttp = client;
}

/** 给某个站点包一层限速：每个请求都排进调度器 */
export function throttled(key: string, gapMs: number, client: HttpClient = http()): HttpClient {
  return {
    raw: (url: string, opts?: FetchOptions) => hostScheduler.run(key, gapMs, () => client.raw(url, opts)),
    text: (url: string, opts?: FetchOptions) => hostScheduler.run(key, gapMs, () => client.text(url, opts)),
    json: <T>(url: string, opts?: FetchOptions) => hostScheduler.run(key, gapMs, () => client.json<T>(url, opts)),
  };
}

export type SearchRunner = (source: SourceRow, query: string, limit: number, log: (m: string) => void) => Promise<RawItem[]>;

let override: SearchRunner | null = null;
/** 测试用：替换真实的搜索请求 */
export function setSearchRunnerForTest(fn: SearchRunner | null): void {
  override = fn;
}

export async function executeSearch(source: SourceRow, query: string, limit: number, log: (m: string) => void): Promise<RawItem[]> {
  if (override) return override(source, query, limit, log);
  const opts = { query, limit, log };
  switch (source.type) {
    case "so360":
      return searchSo360(throttled("news.so.com", 4_000), source.config as So360Config, opts);
    case "deepseek":
      return hostScheduler.run("api.deepseek.com#search", 600, () => searchDeepseek(deepseekKeyFor(source), source.config as DeepseekSearchConfig, opts));
    case "bili":
      return searchBili(throttled("bilibili.com", 4_000), opts);
    case "weibo":
      // 采集结果顺手更新「平台账号」里的 Cookie 状态（失效了在设置页和总览提示）
      return searchWeibo(throttled("weibo.com", 6_000), getCookieHeader("weibo"), opts).then(
        (items) => {
          recordWeiboCollect(true);
          return items;
        },
        (err: unknown) => {
          recordWeiboCollect(false, err instanceof Error ? err.message : String(err));
          throw err;
        },
      );
    case "api": {
      const cfg = source.config as unknown as ListConfig;
      return searchApi(throttled(hostKeyOf(cfg.url, source.id), 3_000), cfg, opts);
    }
    case "local":
      throw new Error("抖音、小红书由本机采集器采集后回传");
    default:
      throw new Error("订阅型信息源不支持关键词搜索");
  }
}
