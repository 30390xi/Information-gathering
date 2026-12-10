/**
 * 内容标注：地市、发布媒体、体裁、风险子类。
 *
 * 新入库的内容在入库时当场标注；补到正文、改了地市词 / 媒体库 / 关键词库以后，后台按 tags_v 把需要的内容重新标注一遍
 * （人工改过的字段不覆盖）。重磅稿件和舆情等级跟传播数据、情感结论有关，在读取时计算（见 tags.ts）。
 */
import { all, get, nowIso, parseJson, run, tx, type Param } from "../db.ts";
import { AhoCorasick } from "../lib/ac.ts";
import { compileTerm, normText } from "../lib/text.ts";
import { detectRegions } from "./regions.ts";
import { matchMedia } from "./media.ts";
import { genreOf } from "./genre.ts";
import { libraryRegionTerms, libraryRiskTerms } from "./keywords.ts";
import { getKeywordLibrary, getTibetSettings, tagsVersion } from "./settings.ts";
import { isGenre, isPlatform, isRegionTag, type Genre, type KeywordLibrary, type MediaLevel, type Platform, type Region, type RegionTag, type TibetSettings } from "../../shared/types.ts";

export type TagInput = { url: string; title: string; summary?: string | null; content?: string | null; author?: string | null; siteName?: string | null; platform: Platform; section?: string | null };
export type ComputedTags = { region: RegionTag | null; regions: Region[]; media: string | null; mediaLevel: MediaLevel | null; genre: Genre; riskTags: string[] };

let regionCache: { settings: TibetSettings; lib: KeywordLibrary; extra: Partial<Record<Region, string[]>> } | null = null;

function regionExtra(): Partial<Record<Region, string[]>> {
  const settings = getTibetSettings();
  const lib = getKeywordLibrary();
  if (regionCache?.settings === settings && regionCache.lib === lib) return regionCache.extra;
  const extra: Partial<Record<Region, string[]>> = {};
  const fromLib = libraryRegionTerms(lib);
  for (const [r, list] of Object.entries(settings.regionTerms) as [Region, string[]][]) if (list.length) extra[r] = [...list];
  for (const [r, list] of Object.entries(fromLib) as [Region, string[]][]) extra[r] = [...(extra[r] ?? []), ...list];
  regionCache = { settings, lib, extra };
  return extra;
}

let riskCache: { lib: KeywordLibrary; ac: AhoCorasick; groups: string[]; internal: Set<string> } | null = null;

function riskIndex() {
  const lib = getKeywordLibrary();
  if (riskCache?.lib === lib) return riskCache;
  const { terms, internal } = libraryRiskTerms(lib);
  const patterns = [];
  const groups: string[] = [];
  for (const t of terms) {
    const c = compileTerm(t.term);
    if (!c || c.norm.length < 2) continue;
    patterns.push(c);
    groups.push(t.group);
  }
  riskCache = { lib, ac: new AhoCorasick(patterns), groups, internal };
  return riskCache;
}

/** 「内部专用」的风险子类（涉外敏感）：命中的内容在报告里默认不列出 */
export function internalRiskGroups(): Set<string> {
  return riskIndex().internal;
}

export function computeTags(it: TagInput): ComputedTags {
  const settings = getTibetSettings();
  const r = detectRegions({ title: it.title, summary: it.summary, content: it.content }, regionExtra());
  const media = matchMedia({ url: it.url, author: it.author, siteName: it.siteName }, settings.media);
  const risk = riskIndex();
  const tags = new Set<string>();
  if (risk.groups.length) {
    for (const text of [normText(it.title), normText(it.summary ?? ""), normText((it.content ?? "").slice(0, 20_000))]) {
      if (!text) continue;
      risk.ac.scan(text, (index) => {
        tags.add(risk.groups[index]!);
      });
    }
  }
  return {
    region: r.region,
    regions: r.regions,
    media: media?.name ?? null,
    mediaLevel: media?.level ?? null,
    genre: genreOf({ platform: it.platform, title: it.title, section: it.section, url: it.url }),
    riskTags: [...tags].slice(0, 12),
  };
}

type Row = {
  id: number;
  url: string;
  title: string;
  summary: string;
  content: string;
  author: string | null;
  site_name: string | null;
  platform: string;
  section: string | null;
  tags_manual: string;
};

const SELECT_ROW = `SELECT i.id, i.url, i.title, i.summary, COALESCE(b.content, '') AS content, i.author, i.site_name, i.platform, i.section, i.tags_manual
  FROM items i LEFT JOIN item_bodies b ON b.item_id = i.id`;

function applyRow(row: Row, version: number): void {
  const manual = new Set(parseJson<string[]>(row.tags_manual, []));
  const t = computeTags({
    url: row.url,
    title: row.title,
    summary: row.summary,
    content: row.content,
    author: row.author,
    siteName: row.site_name,
    platform: isPlatform(row.platform) ? row.platform : "other",
    section: row.section,
  });
  const sets: string[] = ["risk_tags = ?", "tags_v = ?"];
  const params: Param[] = [JSON.stringify(t.riskTags), version];
  if (!manual.has("region")) {
    sets.push("region = ?", "regions = ?");
    params.push(t.region, JSON.stringify(t.regions));
  }
  if (!manual.has("media")) {
    sets.push("media = ?", "media_level = ?");
    params.push(t.media, t.mediaLevel);
  }
  if (!manual.has("genre")) {
    sets.push("genre = ?");
    params.push(t.genre);
  }
  run(`UPDATE items SET ${sets.join(", ")} WHERE id = ?`, ...params, row.id);
}

/** 标注指定的内容（入库时调用） */
export function tagItems(ids: number[]): number {
  if (!ids.length) return 0;
  const version = tagsVersion();
  let n = 0;
  tx(() => {
    for (let i = 0; i < ids.length; i += 200) {
      const part = ids.slice(i, i + 200);
      for (const row of all<Row>(`${SELECT_ROW} WHERE i.id IN (${part.map(() => "?").join(",")})`, ...part)) {
        applyRow(row, version);
        n += 1;
      }
    }
  });
  return n;
}

/** 后台补标注：规则版本变了、补到了正文的内容（每次最多 limit 条） */
export function tagPending(limit = 500): number {
  const version = tagsVersion();
  const rows = all<Row>(`${SELECT_ROW} WHERE i.tags_v < ? ORDER BY i.id DESC LIMIT ?`, version, limit);
  if (!rows.length) return 0;
  tx(() => {
    for (const row of rows) applyRow(row, version);
  });
  return rows.length;
}

export function pendingTagCount(): number {
  return get<{ n: number }>("SELECT COUNT(*) AS n FROM items WHERE tags_v < ?", tagsVersion())?.n ?? 0;
}

let timer: NodeJS.Timeout | null = null;
let busy = false;

/** 后台标注：一批 500 条，有剩余就接着做 */
export function kickTagging(): void {
  if (busy) return;
  busy = true;
  const step = () => {
    try {
      const n = tagPending(500);
      if (n === 500) {
        setTimeout(step, 200).unref?.();
        return;
      }
    } catch (err) {
      console.error("[tibet] 内容标注出错:", err instanceof Error ? err.message : err);
    }
    busy = false;
  };
  setTimeout(step, 50).unref?.();
}

export function startTagWorker(intervalMs = 60_000): void {
  if (timer) return;
  timer = setInterval(() => kickTagging(), intervalMs);
  timer.unref?.();
  kickTagging();
}

export function stopTagWorker(): void {
  if (timer) clearInterval(timer);
  timer = null;
}

/* ------------------------------------------------------------------ *
 * 人工修改
 * ------------------------------------------------------------------ */

export type TagPatch = { region?: RegionTag | null | "auto"; media?: string | null | "auto"; genre?: Genre | null | "auto"; heavy?: boolean | null };

/** 人工改地市、发布媒体、体裁、重磅；"auto" = 恢复自动标注 */
export function patchItemTags(itemId: number, patch: TagPatch): void {
  const row = get<{ tags_manual: string }>("SELECT tags_manual FROM items WHERE id = ?", itemId);
  if (!row) throw new Error("内容不存在");
  const manual = new Set(parseJson<string[]>(row.tags_manual, []));
  const sets: string[] = [];
  const params: Param[] = [];
  let retag = false;
  if (patch.region !== undefined) {
    if (patch.region === "auto") {
      manual.delete("region");
      retag = true;
    } else {
      if (patch.region !== null && !isRegionTag(patch.region)) throw new Error("地市不对");
      manual.add("region");
      sets.push("region = ?", "regions = ?");
      params.push(patch.region, JSON.stringify(patch.region && patch.region !== "全域" ? [patch.region] : []));
    }
  }
  if (patch.media !== undefined) {
    if (patch.media === "auto") {
      manual.delete("media");
      retag = true;
    } else {
      const entry = patch.media ? getTibetSettings().media.find((m) => m.name === patch.media) : null;
      if (patch.media && !entry) throw new Error("媒体库里没有这家媒体");
      manual.add("media");
      sets.push("media = ?", "media_level = ?");
      params.push(entry?.name ?? null, entry?.level ?? null);
    }
  }
  if (patch.genre !== undefined) {
    if (patch.genre === "auto") {
      manual.delete("genre");
      retag = true;
    } else {
      if (patch.genre !== null && !isGenre(patch.genre)) throw new Error("体裁不对");
      manual.add("genre");
      sets.push("genre = ?");
      params.push(patch.genre);
    }
  }
  if (patch.heavy !== undefined) {
    sets.push("heavy_manual = ?");
    params.push(patch.heavy === null ? null : patch.heavy ? 1 : 0);
  }
  sets.push("tags_manual = ?");
  params.push(JSON.stringify([...manual]));
  if (retag) sets.push("tags_v = 0");
  run(`UPDATE items SET ${sets.join(", ")} WHERE id = ?`, ...params, itemId);
  // 内容变了：开放接口按命中记录的更新时间同步
  run("UPDATE mentions SET updated_at = ? WHERE item_id = ?", nowIso(), itemId);
  if (retag) tagItems([itemId]);
}
