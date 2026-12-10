/** 西藏专项：设置（官方媒体库等）的缓存读取、舆情等级的展示 */
import { useEffect, useState } from "react";
import type { MediaEntry, OpinionLevel, TibetSettings } from "../../../shared/types.ts";
import { api } from "./api.ts";

export type TibetSettingsResponse = { settings: TibetSettings; defaultMedia: MediaEntry[]; tagging: { version: number; pending: number } };

let cache: Promise<TibetSettingsResponse> | null = null;

export function loadTibetSettings(force = false): Promise<TibetSettingsResponse> {
  if (!cache || force) cache = api.get<TibetSettingsResponse>("/api/tibet/settings").catch((err) => {
    cache = null;
    throw err;
  });
  return cache;
}

/** 官方媒体名称列表（筛选、改发布媒体用） */
export function useMediaNames(): string[] {
  const [names, setNames] = useState<string[]>([]);
  useEffect(() => {
    let alive = true;
    loadTibetSettings().then((r) => alive && setNames(r.settings.media.filter((m) => m.enabled).map((m) => m.name)), () => undefined);
    return () => {
      alive = false;
    };
  }, []);
  return names;
}

/** 等级的颜色：Ⅰ、Ⅱ级红色，Ⅲ级橙色，Ⅳ级灰色，正面典型绿色（文字本身能读懂，颜色只是辅助） */
export const LEVEL_CLASS: Record<OpinionLevel, string> = {
  l1: "border-high text-high",
  l2: "border-high/70 text-high",
  l3: "border-mid text-mid",
  l4: "border-line-strong text-ink-2",
  positive: "border-ok text-ok",
};
