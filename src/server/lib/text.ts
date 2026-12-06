/**
 * 文本归一化与关键词匹配。
 *
 * 项目关键词匹配、标题指纹、命中高亮都只认这一套归一化：
 *   1. NFKC：全角转半角、兼容字符转标准字符（ＡＩ → ai、① → 1）；
 *   2. 小写；
 *   3. 繁体转简体（单字级，華為 → 华为）；
 *   4. 去掉零宽字符，连续空白折叠成一个空格。
 *
 * 关键词匹配：
 *   - 中文等非字母数字边界按子串匹配；
 *   - 以字母数字开头/结尾的词要求词边界（「ai」不会命中「said」）；
 *   - 结尾写 `*` 表示前缀匹配（「gpt*」命中「gpt4o」）。
 */
import { T2S_PAIRS } from "./t2s-data.ts";

let t2sMap: Map<string, string> | null = null;
let t2sRe: RegExp | null = null;

function ensureT2s(): { map: Map<string, string>; re: RegExp } {
  if (t2sMap && t2sRe) return { map: t2sMap, re: t2sRe };
  const map = new Map<string, string>();
  const chars = [...T2S_PAIRS];
  for (let i = 0; i + 1 < chars.length; i += 2) map.set(chars[i]!, chars[i + 1]!);
  const cls = [...map.keys()].map((c) => c.replace(/[\\\]^-]/g, "\\$&")).join("");
  t2sMap = map;
  t2sRe = new RegExp(`[${cls}]`, "gu");
  return { map, re: t2sRe };
}

const ZERO_WIDTH_RE = /[​-‍⁠﻿­]/g;
const WS_RE = /\s+/g;
const NON_ASCII_RE = /[^\x00-\x7f]/;

/** 归一化一段文本（查询词、索引内容、判定内容都走这里）。 */
export function normText(input: string | null | undefined): string {
  if (!input) return "";
  let s = String(input);
  if (NON_ASCII_RE.test(s)) {
    s = s.normalize("NFKC").toLowerCase().replace(ZERO_WIDTH_RE, "");
    const { map, re } = ensureT2s();
    s = s.replace(re, (ch) => map.get(ch) ?? ch);
  } else {
    s = s.toLowerCase();
  }
  return s.replace(WS_RE, " ").trim();
}

/** 单个码点的归一化结果（用于带位置映射的归一化）。 */
function normChar(cp: string): string {
  if (!NON_ASCII_RE.test(cp)) return cp.toLowerCase();
  const { map } = ensureT2s();
  let out = "";
  for (const ch of cp.normalize("NFKC").toLowerCase()) out += map.get(ch) ?? ch;
  return out.replace(ZERO_WIDTH_RE, "");
}

/**
 * 带位置映射的归一化：返回归一化文本，以及归一化文本每个 UTF-16 单元对应的原文下标。
 * 用于把「在归一化文本里找到的命中」映射回原文做高亮，繁简、全半角都能对上。
 */
export function normalizeWithMap(input: string): { text: string; map: number[] } {
  const parts: string[] = [];
  const map: number[] = [];
  let lastSpace = true;
  let index = 0;
  for (const cp of input) {
    const at = index;
    index += cp.length;
    if (/\s/.test(cp)) {
      if (!lastSpace) {
        parts.push(" ");
        map.push(at);
        lastSpace = true;
      }
      continue;
    }
    const n = normChar(cp);
    if (!n) continue;
    for (let k = 0; k < n.length; k += 1) {
      parts.push(n[k]!);
      map.push(at);
    }
    lastSpace = false;
  }
  if (parts.length && parts[parts.length - 1] === " ") {
    parts.pop();
    map.pop();
  }
  return { text: parts.join(""), map };
}

const WORD_CHAR_RE = /[a-z0-9]/;
export function isWordChar(ch: string | undefined): boolean {
  return Boolean(ch) && WORD_CHAR_RE.test(ch!);
}

export type CompiledTerm = {
  /** 用户写的原词（展示用） */
  raw: string;
  /** 归一化后的匹配串（不含结尾 *） */
  norm: string;
  leftBoundary: boolean;
  rightBoundary: boolean;
  prefix: boolean;
};

/** 把一个关键词编译成匹配器；空词返回 null。 */
export function compileTerm(raw: string): CompiledTerm | null {
  let text = String(raw ?? "").trim();
  let prefix = false;
  if (text.length > 1 && text.endsWith("*")) {
    prefix = true;
    text = text.slice(0, -1);
  }
  const norm = normText(text);
  if (!norm) return null;
  return {
    raw: String(raw).trim(),
    norm,
    leftBoundary: isWordChar(norm[0]),
    rightBoundary: !prefix && isWordChar(norm[norm.length - 1]),
    prefix,
  };
}

/** 在已归一化的文本里找出该词的全部命中起点（满足词边界的才算）。 */
export function findTerm(text: string, term: CompiledTerm, limit = 64): number[] {
  const out: number[] = [];
  if (!text || !term.norm) return out;
  let from = 0;
  while (out.length < limit) {
    const at = text.indexOf(term.norm, from);
    if (at < 0) break;
    const okLeft = !term.leftBoundary || !isWordChar(text[at - 1]);
    const okRight = !term.rightBoundary || !isWordChar(text[at + term.norm.length]);
    if (okLeft && okRight) out.push(at);
    from = at + 1;
  }
  return out;
}

export function hasTerm(text: string, term: CompiledTerm): boolean {
  return findTerm(text, term, 1).length > 0;
}

export type Range = [start: number, end: number];

function mergeRanges(ranges: Range[]): Range[] {
  const sorted = ranges.filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0] || y[1] - x[1]);
  const out: Range[] = [];
  for (const r of sorted) {
    const last = out[out.length - 1];
    if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1]);
    else out.push([r[0], r[1]]);
  }
  return out;
}

/** 计算原文里需要高亮的区间（UTF-16 下标，左闭右开）。 */
export function highlightRanges(original: string, terms: readonly CompiledTerm[], maxRanges = 24): Range[] {
  if (!original || !terms.length) return [];
  const { text, map } = normalizeWithMap(original);
  const ranges: Range[] = [];
  for (const term of terms) {
    for (const at of findTerm(text, term, maxRanges)) {
      const endNorm = at + term.norm.length - 1;
      const start = map[at];
      const endOrig = map[endNorm];
      if (start === undefined || endOrig === undefined) continue;
      const cp = original.codePointAt(endOrig) ?? 0;
      ranges.push([start, endOrig + (cp > 0xffff ? 2 : 1)]);
      if (ranges.length >= maxRanges * 2) break;
    }
  }
  return mergeRanges(ranges).slice(0, maxRanges);
}

export type HitKind = "keyword" | "must";
export type Hit = { start: number; end: number; kind: HitKind; term: string };

/**
 * 原文里全部的关键词命中（UTF-16 下标，左闭右开），按位置排序、互不重叠，并标明是哪个词、主体词还是限定词。
 * 和 highlightRanges 一样走带位置映射的归一化，繁简、全半角、大小写都能对上。重叠时主体词优先，其次取长的。
 */
export function findHits(original: string, terms: readonly { term: CompiledTerm; kind: HitKind }[], max = 300): Hit[] {
  if (!original || !terms.length || max <= 0) return [];
  const { text, map } = normalizeWithMap(original);
  const found: Hit[] = [];
  for (const { term, kind } of terms) {
    for (const at of findTerm(text, term, max)) {
      const start = map[at];
      const endOrig = map[at + term.norm.length - 1];
      if (start === undefined || endOrig === undefined) continue;
      const cp = original.codePointAt(endOrig) ?? 0;
      found.push({ start, end: endOrig + (cp > 0xffff ? 2 : 1), kind, term: term.raw });
    }
  }
  found.sort((a, b) => a.start - b.start || (a.kind === b.kind ? b.end - a.end : a.kind === "keyword" ? -1 : 1));
  const out: Hit[] = [];
  let lastEnd = 0;
  for (const h of found) {
    if (h.start < lastEnd) continue;
    out.push(h);
    lastEnd = h.end;
    if (out.length >= max) break;
  }
  return out;
}

/**
 * 截一段围绕第一个命中的摘要，并给出摘要内的高亮区间。
 * 没有命中时取开头。
 */
export function makeSnippet(original: string, terms: readonly CompiledTerm[], maxLen = 160): { text: string; ranges: Range[] } {
  const source = (original ?? "").replace(/\s+/g, " ").trim();
  if (!source) return { text: "", ranges: [] };
  const all = highlightRanges(source, terms, 48);
  if (source.length <= maxLen) return { text: source, ranges: all };
  const first = all[0]?.[0] ?? 0;
  let start = Math.max(0, first - Math.floor(maxLen / 3));
  if (start + maxLen > source.length) start = Math.max(0, source.length - maxLen);
  // 不要从代理对中间截断
  if (start > 0 && /[\udc00-\udfff]/.test(source[start] ?? "")) start -= 1;
  const end = Math.min(source.length, start + maxLen);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < source.length ? "…" : "";
  const text = prefix + source.slice(start, end) + suffix;
  const shift = prefix.length - start;
  const ranges = all
    .filter(([a, b]) => a < end && b > start)
    .map(([a, b]): Range => [Math.max(a, start) + shift, Math.min(b, end) + shift]);
  return { text, ranges };
}

/** 粗略判断一段文字是否以中文为主。 */
export function isZh(value: string | null | undefined): boolean {
  const t = typeof value === "string" ? value : "";
  let zh = 0;
  for (let i = 0; i < t.length; i++) {
    const c = t.charCodeAt(i);
    if (c >= 0x4e00 && c <= 0x9fff) zh += 1;
  }
  return zh >= 2 && zh / Math.max(t.length, 1) >= 0.12;
}

/** 取 URL 的主机名（小写、去 www.）；无效 URL 返回空串。 */
export function hostOf(url: string | null | undefined): string {
  if (!url) return "";
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return "";
  }
}

/** 域名后缀匹配：36kr.com 命中 www.36kr.com 与 m.36kr.com，不命中 a36kr.com。 */
export function domainMatches(host: string, domain: string): boolean {
  const d = domain.trim().toLowerCase().replace(/^\*\./, "").replace(/^www\./, "");
  if (!d || !host) return false;
  return host === d || host.endsWith("." + d);
}

/**
 * 把检索框里的一句话拆成词：空格分词，双引号包住的是整体短语，
 * `-词` 表示排除，`title:词` 只在标题里找。
 */
export function parseSearchQuery(input: string): { include: { term: string; titleOnly: boolean }[]; exclude: string[] } {
  const include: { term: string; titleOnly: boolean }[] = [];
  const exclude: string[] = [];
  const re = /(-)?(title:|标题:)?(?:"([^"]+)"|“([^”]+)”|(\S+))/gi;
  for (const m of String(input ?? "").matchAll(re)) {
    const term = (m[3] ?? m[4] ?? m[5] ?? "").trim();
    if (!term || term === "-") continue;
    if (m[1]) exclude.push(term);
    else include.push({ term, titleOnly: Boolean(m[2]) });
  }
  return { include: include.slice(0, 12), exclude: exclude.slice(0, 12) };
}
