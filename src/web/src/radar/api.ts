import { useCallback, useEffect, useRef, useState } from "react";
import type { RuleNode, SourceScope } from "../../../shared/radar-rule.ts";
import type {
  HitView,
  MonitorConfig,
  MonitorView,
  PreviewResult,
  PreviewSample,
  RadarOverview,
  RadarProviderInfo,
  RadarSourceInfo,
} from "../../../shared/radar-types.ts";
import { t } from "../lib/i18n.ts";

export type { HitView, MonitorConfig, MonitorView, PreviewResult, PreviewSample, RadarOverview, RadarProviderInfo, RadarSourceInfo, RuleNode, SourceScope };

export type RadarMeta = {
  scope: "site" | "personal";
  providers: RadarProviderInfo[];
  sources: RadarSourceInfo[];
  categories: { key: string; label: string }[];
  kinds: { key: string; label: string }[];
  intervalOptions: number[];
  quota: { maxMonitors: number | null; maxTasks: number; minIntervalSec: number; aiAllowed: boolean; used: number };
  aiReady: boolean;
  telegramReady: boolean;
  publicBaseUrl: string | null;
};

export type InboxHit = HitView & { monitorName: string };

export type SaveResponse = {
  monitor: MonitorView;
  warnings: string[];
  backfill: { scanned: number; matched: number; inserted: number } | null;
};

export type SearchResponse = {
  rule: RuleNode | null;
  total: number;
  scanned: number;
  truncated: boolean;
  usesIndex: boolean;
  elapsedMs: number;
  items: PreviewSample[];
};

export class ApiError extends Error {
  status: number;
  details: { path: string; message: string }[];
  constructor(message: string, status: number, details: { path: string; message: string }[] = []) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

/** JSON 请求：非 2xx 抛出带服务端错误信息的 ApiError。管理密码由全局 fetch 包装自动附带。 */
export async function radarFetch<T>(url: string, init: RequestInit & { json?: unknown } = {}): Promise<T> {
  const { json, ...rest } = init;
  const headers = new Headers(rest.headers);
  if (json !== undefined) headers.set("content-type", "application/json");
  const res = await fetch(url, { ...rest, headers, body: json !== undefined ? JSON.stringify(json) : rest.body });
  const body = (await res.json().catch(() => ({}))) as { error?: string; errors?: { path: string; message: string }[] };
  if (!res.ok) throw new ApiError(body.error ?? t("请求失败（{status}）", { status: res.status }), res.status, body.errors ?? []);
  return body as T;
}

/** 简单的数据加载 hook：url 为 null 时不请求；reload() 重新拉取；refreshMs 设定时自动刷新。 */
export function useRadarData<T>(url: string | null, refreshMs = 0): { data: T | null; error: string | null; loading: boolean; reload: () => void; setData: (fn: (d: T | null) => T | null) => void } {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(Boolean(url));
  const [nonce, setNonce] = useState(0);
  const reload = useCallback(() => setNonce((n) => n + 1), []);
  const first = useRef(true);
  useEffect(() => {
    first.current = true;
    setData(null);
  }, [url]);
  useEffect(() => {
    if (!url) {
      setLoading(false);
      return;
    }
    const ac = new AbortController();
    if (first.current) setLoading(true);
    radarFetch<T>(url, { signal: ac.signal, cache: "no-store" })
      .then((d) => {
        setData(d);
        setError(null);
      })
      .catch((err: unknown) => {
        if (ac.signal.aborted) return;
        setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!ac.signal.aborted) {
          setLoading(false);
          first.current = false;
        }
      });
    return () => ac.abort();
  }, [url, nonce]);
  useEffect(() => {
    if (!url || !refreshMs) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") reload();
    }, refreshMs);
    return () => window.clearInterval(timer);
  }, [url, refreshMs, reload]);
  return { data, error, loading, reload, setData };
}

/** 防抖值：编辑器里规则一改就预览，但不要每敲一个字就请求一次。 */
export function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const timer = window.setTimeout(() => setV(value), ms);
    return () => window.clearTimeout(timer);
  }, [value, ms]);
  return v;
}

export function formatInterval(sec: number): string {
  if (sec < 3600) return t("{n} 分钟", { n: Math.round(sec / 60) });
  if (sec < 86_400) return t("{n} 小时", { n: Math.round((sec / 3600) * 10) / 10 });
  return t("{n} 天", { n: Math.round((sec / 86_400) * 10) / 10 });
}

export function relativeTime(iso: string | null | undefined, nowMs = Date.now()): string {
  if (!iso) return "";
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return "";
  const diff = Math.round((nowMs - ts) / 1000);
  if (diff < 0) {
    const ahead = -diff;
    if (ahead < 60) return t("即将");
    if (ahead < 3600) return t("{n} 分钟后", { n: Math.round(ahead / 60) });
    if (ahead < 86_400) return t("{n} 小时后", { n: Math.round(ahead / 3600) });
    return t("{n} 天后", { n: Math.round(ahead / 86_400) });
  }
  if (diff < 60) return t("刚刚");
  if (diff < 3600) return t("{n} 分钟前", { n: Math.round(diff / 60) });
  if (diff < 86_400) return t("{n} 小时前", { n: Math.round(diff / 3600) });
  if (diff < 30 * 86_400) return t("{n} 天前", { n: Math.round(diff / 86_400) });
  return new Date(ts).toLocaleDateString();
}
