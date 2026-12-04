import { XMLParser } from "fast-xml-parser";
/** RSS / Atom 解析。 */
import { extractImageFromHtml, sanitizeImageUrl } from "../lib/normalize.ts";

// processEntities: false —— Reddit 的 atom feed 里实体太多，默认的展开上限（1000）会直接抛错；
// 实体在后续 cleanText / decodeEntities 里统一处理。
const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  trimValues: true,
  processEntities: false,
});

export function asArray<T>(v: T | T[] | undefined): T[] {
  if (v === undefined || v === null) return [];
  return Array.isArray(v) ? v : [v];
}

export function textOf(v: unknown): string {
  if (v === null || v === undefined) return "";
  if (typeof v === "string") return v;
  if (typeof v === "number") return String(v);
  if (typeof v === "object") {
    const o = v as Record<string, unknown>;
    const t = o["#text"];
    if (typeof t === "string") return t;
    if (typeof t === "number") return String(t);
  }
  return "";
}

export function mediaUrlOf(v: unknown, base: string): string | null {
  for (const entry of asArray(v as unknown | unknown[])) {
    if (!entry) continue;
    if (typeof entry === "string") {
      const u = sanitizeImageUrl(entry, base);
      if (u) return u;
    } else if (typeof entry === "object") {
      const o = entry as Record<string, unknown>;
      const type = String(o["@_type"] ?? o["@_medium"] ?? "").toLowerCase();
      if (type && !type.includes("image") && type !== "medium") {
        // enclosure 可能是音频/视频，非图片则跳过
        if (type.startsWith("audio/") || type.startsWith("video/")) continue;
      }
      const u = sanitizeImageUrl(o["@_url"] ?? o["@_href"], base);
      if (u) return u;
    }
  }
  return null;
}

export function imageOf(it: FeedItem, rawHtml: string, link: string): string | null {
  return (
    mediaUrlOf(it["media:thumbnail"], link) ||
    mediaUrlOf(it["media:content"], link) ||
    mediaUrlOf(it.enclosure, link) ||
    mediaUrlOf(it["itunes:image"], link) ||
    extractImageFromHtml(rawHtml, link)
  );
}

export function linkOf(v: unknown): string {
  if (typeof v === "string") return v;
  if (Array.isArray(v)) {
    const alternates = v.filter(
      (item) => item && typeof item === "object" && (!("@_rel" in item) || (item as Record<string, unknown>)["@_rel"] === "alternate"),
    );
    for (const item of [...alternates, ...v]) {
      const l = linkOf(item);
      if (l && !l.includes("comments")) return l;
    }
    return "";
  }
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    const href = o["@_href"] ?? o["@_url"];
    if (typeof href === "string") return href;
  }
  return "";
}

export type FeedItem = Record<string, unknown>;

export function parseFeed(xml: string): { title: string; items: FeedItem[] } {
  const doc = parser.parse(xml) as Record<string, unknown>;
  const rss = doc.rss as { channel?: { title?: unknown; item?: FeedItem | FeedItem[] } } | undefined;
  if (rss?.channel) {
    return {
      title: textOf(rss.channel.title),
      items: asArray(rss.channel.item),
    };
  }
  const feed = doc.feed as { title?: unknown; entry?: FeedItem | FeedItem[] } | undefined;
  if (feed) {
    return { title: textOf(feed.title), items: asArray(feed.entry) };
  }
  throw new Error("无法识别的 feed 格式（既不是 rss 也不是 atom）");
}
