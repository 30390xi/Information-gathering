/**
 * 项目关键词规则。
 *
 *   主体词 keywords   命中任一项即可；一项里用 + 连接表示这些词要同时出现，例如「九寨沟+门票」
 *   限定词 mustWords  可选；设置后还必须命中其中一项（给重名地名加限定：主体词「黄龙」，限定词「松潘」「景区」「阿坝」）
 *   排除词 exclude    命中任一项就不收录（同样支持 +）
 *
 * 匹配作用于归一化后的标题、摘要、正文（繁简、全半角、大小写互通），
 * 一项里的多个词可以分别出现在不同字段里。
 *
 * 搜索结果的「信任模式」：某个项目用自己的搜索词搜到的内容，即使标题摘要里没写出主体词
 * （视频、帖子常见），也先收进来交给 AI 判断相关性；排除词和限定词照常生效。
 */
import { compileTerm, hasTerm, normText, type CompiledTerm } from "../lib/text.ts";

export type Entry = { raw: string; terms: CompiledTerm[] };
export type CompiledRule = { keywords: Entry[]; must: Entry[]; exclude: Entry[] };
export type MatchDoc = { title: string; summary?: string | null; content?: string | null };
export type MatchResult = { terms: string[]; trusted: boolean };

export const RULE_LIMITS = { entries: 50, entryLength: 64, queries: 12, queryLength: 60 } as const;

const SPLIT_RE = /\s*[+＋]\s*/;

export function parseEntry(raw: string): Entry | null {
  const text = String(raw ?? "").trim();
  if (!text) return null;
  const terms = text
    .split(SPLIT_RE)
    .map((t) => compileTerm(t))
    .filter((t): t is CompiledTerm => Boolean(t));
  return terms.length ? { raw: text, terms } : null;
}

export function compileRule(input: { keywords: string[]; mustWords: string[]; excludeWords: string[] }): CompiledRule {
  const compile = (list: string[]) => list.map(parseEntry).filter((e): e is Entry => Boolean(e));
  return { keywords: compile(input.keywords), must: compile(input.mustWords), exclude: compile(input.excludeWords) };
}

/** 一条内容的归一化文本（按字段分开，避免跨字段拼出原文没有的词）。 */
export class DocTexts {
  readonly fields: string[];
  constructor(doc: MatchDoc) {
    this.fields = [normText(doc.title), normText(doc.summary ?? ""), normText((doc.content ?? "").slice(0, 20_000))].filter(Boolean);
  }
  has(term: CompiledTerm): boolean {
    return this.fields.some((f) => hasTerm(f, term));
  }
  matches(entry: Entry): boolean {
    return entry.terms.every((t) => this.has(t));
  }
}

export function matchRule(rule: CompiledRule, doc: MatchDoc | DocTexts, trustedQuery?: string | null): MatchResult | null {
  const texts = doc instanceof DocTexts ? doc : new DocTexts(doc);
  if (rule.exclude.some((e) => texts.matches(e))) return null;
  if (rule.must.length && !rule.must.some((e) => texts.matches(e))) return null;
  const hits = rule.keywords.filter((e) => texts.matches(e)).map((e) => e.raw);
  if (hits.length) return { terms: hits, trusted: false };
  if (trustedQuery) return { terms: [trustedQuery], trusted: true };
  return null;
}

/** 内容里出现了哪些主体词（不看排除词、限定词）：项目自己的点评页面上的内容直接收录，只用它记下命中词给详情高亮 */
export function keywordHits(rule: CompiledRule, doc: MatchDoc | DocTexts): string[] {
  const texts = doc instanceof DocTexts ? doc : new DocTexts(doc);
  return rule.keywords.filter((e) => texts.matches(e)).map((e) => e.raw);
}

/** 主体词生成搜索词：「九寨沟+门票」→「九寨沟 门票」。 */
export function queriesFromKeywords(keywords: string[]): string[] {
  const out: string[] = [];
  for (const k of keywords) {
    const q = String(k).split(SPLIT_RE).map((s) => s.trim().replace(/\*$/, "")).filter(Boolean).join(" ");
    if (q && !out.includes(q)) out.push(q);
  }
  return out.slice(0, RULE_LIMITS.queries);
}

/** 清洗用户填的词表：去空白、去重、限长；超限抛出可读的错误。 */
export function cleanWordList(input: unknown, label: string, max: number = RULE_LIMITS.entries, maxLen: number = RULE_LIMITS.entryLength): string[] {
  const arr = Array.isArray(input) ? input : typeof input === "string" ? input.split(/[\n,，、；;]/) : [];
  const out: string[] = [];
  for (const raw of arr) {
    const v = String(raw ?? "").replace(/\s+/g, " ").trim();
    if (!v) continue;
    if (v.length > maxLen) throw new Error(`${label}「${v.slice(0, 20)}…」太长（最多 ${maxLen} 字）`);
    if (!out.includes(v)) out.push(v);
  }
  if (out.length > max) throw new Error(`${label}最多 ${max} 项`);
  return out;
}
