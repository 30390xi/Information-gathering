import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "./api.ts";

export type Loadable<T> = {
  data: T | null;
  error: string | null;
  loading: boolean;
  reload: () => Promise<void>;
  setData: (v: T) => void;
};

/**
 * 读接口：首次加载、手动刷新、可选的定时刷新。
 * 刷新时保留旧数据（界面不闪），出错时保留上一次的数据并给出错误信息。
 */
export function useApi<T>(path: string | null, opts: { refreshMs?: number } = {}): Loadable<T> {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(Boolean(path));
  const current = useRef(path);
  current.current = path;

  const reload = useCallback(async () => {
    if (!path) return;
    setLoading(true);
    try {
      const v = await api.get<T>(path);
      if (current.current === path) {
        setData(v);
        setError(null);
      }
    } catch (err) {
      if (current.current === path) setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (current.current === path) setLoading(false);
    }
  }, [path]);

  useEffect(() => {
    void reload();
  }, [reload]);

  useEffect(() => {
    if (!opts.refreshMs || !path) return;
    const t = setInterval(() => {
      if (document.visibilityState === "visible") void reload();
    }, opts.refreshMs);
    return () => clearInterval(t);
  }, [opts.refreshMs, path, reload]);

  return { data, error, loading, reload, setData };
}

/** 测量元素的宽和高（展示模式按可用空间排卡片、画图表） */
export function useSize<E extends HTMLElement>(): [(el: E | null) => void, { width: number; height: number }] {
  const [size, setSize] = useState({ width: 0, height: 0 });
  const observer = useRef<ResizeObserver | null>(null);
  const setRef = useCallback((el: E | null) => {
    observer.current?.disconnect();
    observer.current = null;
    if (!el) return;
    const read = (r: { width: number; height: number }) =>
      setSize((s) => (s.width === Math.round(r.width) && s.height === Math.round(r.height) ? s : { width: Math.round(r.width), height: Math.round(r.height) }));
    const ro = new ResizeObserver((entries) => entries[0] && read(entries[0].contentRect));
    ro.observe(el);
    observer.current = ro;
    read(el.getBoundingClientRect());
  }, []);
  useEffect(() => () => observer.current?.disconnect(), []);
  return [setRef, size];
}

/** 当前时间，每 ms 毫秒更新一次（时钟、「几分钟前」） */
export function useNow(ms: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

export function useMediaQuery(query: string): boolean {
  const [match, setMatch] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const mq = window.matchMedia(query);
    const on = () => setMatch(mq.matches);
    on();
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, [query]);
  return match;
}

export function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return v;
}

/**
 * 测量元素宽度（图表按容器宽度绘制，保证细线清晰）。
 * 用回调 ref：元素被卸载又重新挂载（比如切换表格/图表视图）时会重新监听。
 */
export function useWidth<E extends HTMLElement>(): [(el: E | null) => void, number] {
  const [width, setWidth] = useState(0);
  const observer = useRef<ResizeObserver | null>(null);
  const setRef = useCallback((el: E | null) => {
    observer.current?.disconnect();
    observer.current = null;
    if (!el) return;
    const ro = new ResizeObserver((entries) => setWidth(Math.round(entries[0]?.contentRect.width ?? 0)));
    ro.observe(el);
    observer.current = ro;
    setWidth(Math.round(el.getBoundingClientRect().width));
  }, []);
  useEffect(() => () => observer.current?.disconnect(), []);
  return [setRef, width];
}
