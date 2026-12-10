/**
 * 项目关键词规则。
 *
 *   主体词 keywords   命中任一项即可；一项里用 + 连接表示这些词要同时出现，例如「九寨沟+门票」
 *   限定词 mustWords  可选；设置后还必须命中其中一项（给重名地名加限定：主体词「黄龙」，限定词「松潘」「景区」「阿坝」）
 *   排除词 exclude    命中任一项就不收录（同样支持 +）
 *
 * 每一项也可以写成规则串（和《西藏文旅舆情监测关键词库》的写法一致）：
 *   &&  并且        西藏 && 旅游
 *   ||  或者        西藏 && (景区 || 景点)
 *   -   不含        西藏 && (招标 || 中标) -(旅游 || 文旅)
 *   ( ) 分组；空格隔开的几个词要同时出现（318 国道 = 318 并且 国道）
 * 中英文括号都可以；没写运算符的两段之间按「并且」算。
 *
 * 匹配作用于归一化后的标题、摘要、正文（繁简、全半角、大小写互通），
 * 一项里的多个词可以分别出现在不同字段里。规则里的全部词编进一个多模式自动机，一条内容只扫描一遍。
 *
 * 搜索结果的「信任模式」：某个项目用自己的搜索词搜到的内容，即使标题摘要里没写出主体词
 * （视频、帖子常见），也先收进来交给 AI 判断相关性；排除词和限定词照常生效。
 */
import { AhoCorasick } from "../lib/ac.ts";
import { compileTerm, normText, type CompiledTerm } from "../lib/text.ts";

export type Expr =
  | { kind: "words"; words: CompiledTerm[] }
  | { kind: "and" | "or"; items: Expr[] }
  | { kind: "not"; item: Expr };

/** terms：这一项里要出现的全部词（规则串里「不含」的词不算），用于高亮和生成搜索词 */
export type Entry = { raw: string; terms: CompiledTerm[]; expr: Expr | null };
export type CompiledRule = {
  keywords: Entry[];
  must: Entry[];
  exclude: Entry[];
  /** 规则里出现的全部词（去重）和它们的自动机 */
  words: CompiledTerm[];
  ac: AhoCorasick;
  wordId: Map<string, number>;
};
export type MatchDoc = { title: string; summary?: string | null; content?: string | null };
export type MatchResult = { terms: string[]; trusted: boolean };

/**
 * 限额：普通词最长 64 字；规则串（关键词库里的组合规则）最长 6000 字。
 * 关键词库导入的项目有上千个词，所以条目上限放宽到 3000。
 */
export const RULE_LIMITS = { entries: 3000, entryLength: 64, exprLength: 6000, queries: 60, queryLength: 60 } as const;

const SPLIT_RE = /\s*[+＋]\s*/;
const EXPR_RE = /&&|\|\||＆＆|｜｜|[()（）]|(^|\s)[-－!！](?=\S)/;

/** 这一项是不是规则串（含 && || 括号 或以 - 开头的排除段） */
export function isExpression(raw: string): boolean {
  return EXPR_RE.test(raw);
}

type Token = { t: "and" | "or" | "not" | "lp" | "rp" } | { t: "term"; v: string };

function tokenize(src: string): Token[] {
  const out: Token[] = [];
  let i = 0;
  const n = src.length;
  const isSpace = (c: string | undefined) => c !== undefined && /\s/.test(c);
  const opAt = (k: number): Token | null => {
    const two = src.slice(k, k + 2);
    if (two === "&&" || two === "＆＆") return { t: "and" };
    if (two === "||" || two === "｜｜") return { t: "or" };
    const c = src[k];
    if (c === "(" || c === "（") return { t: "lp" };
    if (c === ")" || c === "）") return { t: "rp" };
    return null;
  };
  while (i < n) {
    const c = src[i]!;
    if (isSpace(c)) {
      i += 1;
      continue;
    }
    const op = opAt(i);
    if (op) {
      out.push(op);
      i += op.t === "and" || op.t === "or" ? 2 : 1;
      continue;
    }
    // 词首的 - 或 ! 表示「不含」
    if ((c === "-" || c === "－" || c === "!" || c === "！") && i + 1 < n && !isSpace(src[i + 1])) {
      out.push({ t: "not" });
      i += 1;
      continue;
    }
    // 词：读到下一个运算符、括号，或「空格 + 不含号」为止（词里可以有空格）
    let j = i;
    while (j < n) {
      if (opAt(j)) break;
      if (isSpace(src[j]) && j + 1 < n && "-－!！".includes(src[j + 1]!) && j + 2 < n && !isSpace(src[j + 2])) break;
      j += 1;
    }
    const v = src.slice(i, j).trim();
    if (v) out.push({ t: "term", v });
    i = j;
  }
  return out;
}

function wordsOf(v: string): CompiledTerm[] {
  return v
    .replace(/^@/, "")
    .split(/\s+/)
    .map((w) => compileTerm(w))
    .filter((t): t is CompiledTerm => Boolean(t));
}

/** 解析规则串；语法错误抛出可读的错误 */
export function parseExpression(src: string): Expr {
  const tokens = tokenize(src);
  let pos = 0;
  const peek = () => tokens[pos];
  const parseOr = (): Expr => {
    const items = [parseAnd()];
    while (peek()?.t === "or") {
      pos += 1;
      items.push(parseAnd());
    }
    return items.length === 1 ? items[0]! : { kind: "or", items };
  };
  const parseAnd = (): Expr => {
    const items = [parseUnary()];
    for (;;) {
      const tk = peek();
      if (!tk || tk.t === "or" || tk.t === "rp") break;
      if (tk.t === "and") pos += 1;
      items.push(parseUnary());
    }
    return items.length === 1 ? items[0]! : { kind: "and", items };
  };
  const parseUnary = (): Expr => {
    const tk = peek();
    if (!tk) throw new Error(`规则「${src.slice(0, 30)}」不完整`);
    if (tk.t === "not") {
      pos += 1;
      return { kind: "not", item: parseUnary() };
    }
    if (tk.t === "lp") {
      pos += 1;
      const inner = parseOr();
      if (peek()?.t !== "rp") throw new Error(`规则「${src.slice(0, 30)}」括号不配对`);
      pos += 1;
      return inner;
    }
    if (tk.t === "term") {
      pos += 1;
      const words = wordsOf(tk.v);
      if (!words.length) throw new Error(`规则「${src.slice(0, 30)}」里有空词`);
      return { kind: "words", words };
    }
    throw new Error(`规则「${src.slice(0, 30)}」写法不对（运算符位置有误）`);
  };
  const expr = parseOr();
  if (pos < tokens.length) throw new Error(`规则「${src.slice(0, 30)}」括号不配对或多了运算符`);
  return expr;
}

/** 规则串里要出现的词（「不含」分支里的不算） */
function positiveWords(e: Expr, out: CompiledTerm[] = []): CompiledTerm[] {
  if (e.kind === "words") out.push(...e.words);
  else if (e.kind === "and" || e.kind === "or") for (const it of e.items) positiveWords(it, out);
  return out;
}

function allWords(e: Expr, out: CompiledTerm[] = []): CompiledTerm[] {
  if (e.kind === "words") out.push(...e.words);
  else if (e.kind === "not") allWords(e.item, out);
  else for (const it of e.items) allWords(it, out);
  return out;
}

export function parseEntry(raw: string): Entry | null {
  const text = String(raw ?? "").trim();
  if (!text) return null;
  if (isExpression(text)) {
    const expr = parseExpression(text);
    const terms = positiveWords(expr);
    return { raw: text, terms, expr };
  }
  const terms = text
    .split(SPLIT_RE)
    .map((t) => compileTerm(t))
    .filter((t): t is CompiledTerm => Boolean(t));
  return terms.length ? { raw: text, terms, expr: null } : null;
}

const wordKey = (t: CompiledTerm) => `${t.norm}\u0000${t.leftBoundary ? 1 : 0}${t.rightBoundary ? 1 : 0}`;

/** 把若干条目的词编进一个自动机（项目规则、地名表、风险词都用它） */
export function buildWordIndex(entries: Entry[]): Pick<CompiledRule, "words" | "ac" | "wordId"> {
  const words: CompiledTerm[] = [];
  const wordId = new Map<string, number>();
  const add = (t: CompiledTerm) => {
    const k = wordKey(t);
    if (!wordId.has(k)) {
      wordId.set(k, words.length);
      words.push(t);
    }
  };
  for (const e of entries) {
    if (e.expr) allWords(e.expr).forEach(add);
    else e.terms.forEach(add);
  }
  return { words, wordId, ac: new AhoCorasick(words) };
}

export function compileRule(input: { keywords: string[]; mustWords: string[]; excludeWords: string[] }): CompiledRule {
  const compile = (list: string[]) => list.map(parseEntry).filter((e): e is Entry => Boolean(e));
  const keywords = compile(input.keywords);
  const must = compile(input.mustWords);
  const exclude = compile(input.excludeWords);
  return { keywords, must, exclude, ...buildWordIndex([...keywords, ...must, ...exclude]) };
}

/** 一条内容的归一化文本（按字段分开，避免跨字段拼出原文没有的词）。 */
export class DocTexts {
  readonly fields: string[];
  private cache = new WeakMap<object, Set<number>>();
  constructor(doc: MatchDoc) {
    this.fields = [normText(doc.title), normText(doc.summary ?? ""), normText((doc.content ?? "").slice(0, 20_000))].filter(Boolean);
  }
  /** 这组词（自动机）里在内容中出现过的词的下标；同一个自动机只扫描一次 */
  present(index: Pick<CompiledRule, "ac">): Set<number> {
    let hit = this.cache.get(index.ac);
    if (!hit) {
      hit = new Set<number>();
      for (const f of this.fields) index.ac.present(f, hit);
      this.cache.set(index.ac, hit);
    }
    return hit;
  }
}

type HasWord = (t: CompiledTerm) => boolean;

function evalExpr(e: Expr, has: HasWord): boolean {
  switch (e.kind) {
    case "words":
      return e.words.every(has);
    case "and":
      return e.items.every((it) => evalExpr(it, has));
    case "or":
      return e.items.some((it) => evalExpr(it, has));
    case "not":
      return !evalExpr(e.item, has);
  }
}

export function entryMatches(entry: Entry, has: HasWord): boolean {
  return entry.expr ? evalExpr(entry.expr, has) : entry.terms.every(has);
}

const SHORT_RAW_LIMIT = 40;

/** 超长规则串（如关键词库拼出的「(区域1 || …) && (主题1 || …)」）命中时，提取文内实际出现的具体词组合 */
function explainExpr(e: Expr, has: HasWord): string[] {
  switch (e.kind) {
    case "words":
      return e.words.every(has) ? [e.words.map((w) => w.raw).join("+")] : [];
    case "not":
      return !evalExpr(e.item, has) ? [""] : [];
    case "or": {
      const out: string[] = [];
      for (const it of e.items) {
        for (const h of explainExpr(it, has)) {
          if (h && !out.includes(h)) out.push(h);
          if (out.length >= 3) return out;
        }
      }
      return out;
    }
    case "and": {
      let acc: string[][] = [[]];
      for (const it of e.items) {
        const parts = explainExpr(it, has);
        if (!parts.length) return [];
        const nonEmpty = parts.filter(Boolean);
        if (!nonEmpty.length) continue;
        const next: string[][] = [];
        for (const a of acc) {
          for (const b of nonEmpty) {
            if (next.length < 3) next.push([...a, b]);
          }
        }
        acc = next;
      }
      return acc.map((list) => list.join("+")).filter(Boolean);
    }
  }
}

function matchedTermsOf(entry: Entry, has: HasWord): string[] {
  if (!entryMatches(entry, has)) return [];
  if (entry.expr && entry.raw.length > SHORT_RAW_LIMIT) {
    const explained = explainExpr(entry.expr, has);
    if (explained.length) return explained;
  }
  return [entry.raw];
}

function collectHits(entries: Entry[], has: HasWord, limit = 10): string[] {
  const hits: string[] = [];
  for (const e of entries) {
    for (const t of matchedTermsOf(e, has)) {
      if (!hits.includes(t)) hits.push(t);
      if (hits.length >= limit) return hits;
    }
  }
  return hits;
}

function hasFn(rule: Pick<CompiledRule, "ac" | "wordId">, texts: DocTexts): HasWord {
  const present = texts.present(rule);
  return (t) => {
    const id = rule.wordId.get(wordKey(t));
    return id !== undefined && present.has(id);
  };
}

export function matchRule(rule: CompiledRule, doc: MatchDoc | DocTexts, trustedQuery?: string | null): MatchResult | null {
  const texts = doc instanceof DocTexts ? doc : new DocTexts(doc);
  const has = hasFn(rule, texts);
  if (rule.exclude.some((e) => entryMatches(e, has))) return null;
  if (rule.must.length && !rule.must.some((e) => entryMatches(e, has))) return null;
  const hits = collectHits(rule.keywords, has, 10);
  if (hits.length) return { terms: hits, trusted: false };
  if (trustedQuery) return { terms: [trustedQuery], trusted: true };
  return null;
}

/** 内容里出现了哪些主体词（不看排除词、限定词）：项目自己的点评页面上的内容直接收录，只用它记下命中词给详情高亮 */
export function keywordHits(rule: CompiledRule, doc: MatchDoc | DocTexts): string[] {
  const texts = doc instanceof DocTexts ? doc : new DocTexts(doc);
  const has = hasFn(rule, texts);
  return collectHits(rule.keywords, has, 10);
}

/** 条目里要高亮的词：「九寨沟+门票」拆成两个词；规则串取其中要出现的词 */
export function entryHighlightWords(raw: string): string[] {
  try {
    const e = parseEntry(raw);
    return e ? e.terms.map((t) => t.raw) : [];
  } catch {
    return [];
  }
}

/** 规则串展开成几组「同时出现的词」（不含「不含」的部分），最多 limit 组：用来生成搜索词 */
function conjunctions(e: Expr, limit: number): string[][] {
  if (e.kind === "words") return [e.words.map((w) => w.raw)];
  if (e.kind === "not") return [[]];
  if (e.kind === "or") return e.items.flatMap((it) => conjunctions(it, limit)).slice(0, limit);
  let acc: string[][] = [[]];
  for (const it of e.items) {
    const parts = conjunctions(it, limit);
    const next: string[][] = [];
    for (const a of acc) for (const b of parts) if (next.length < limit) next.push([...a, ...b]);
    acc = next;
  }
  return acc;
}

/** 主体词生成搜索词：「九寨沟+门票」→「九寨沟 门票」；规则串「西藏 && (景区 || 景点)」→「西藏 景区」「西藏 景点」。 */
export function queriesFromKeywords(keywords: string[]): string[] {
  const out: string[] = [];
  const push = (q: string) => {
    const v = q.replace(/\s+/g, " ").trim().slice(0, RULE_LIMITS.queryLength);
    if (v && !out.includes(v)) out.push(v);
  };
  for (const k of keywords) {
    const raw = String(k);
    if (isExpression(raw)) {
      try {
        for (const words of conjunctions(parseExpression(raw), 3)) push(words.map((w) => w.replace(/\*$/, "")).join(" "));
      } catch {
        /* 写法有误的规则不生成搜索词 */
      }
    } else {
      push(raw.split(SPLIT_RE).map((s) => s.trim().replace(/\*$/, "")).filter(Boolean).join(" "));
    }
    if (out.length >= RULE_LIMITS.queries) break;
  }
  return out.slice(0, RULE_LIMITS.queries);
}

/** 清洗用户填的词表：去空白、去重、限长；规则串检查语法；超限抛出可读的错误。 */
export function cleanWordList(input: unknown, label: string, max: number = RULE_LIMITS.entries, maxLen: number = RULE_LIMITS.entryLength): string[] {
  const arr = Array.isArray(input) ? input : typeof input === "string" ? splitWordList(input) : [];
  const out: string[] = [];
  for (const raw of arr) {
    const v = String(raw ?? "").replace(/\s+/g, " ").trim();
    if (!v) continue;
    if (isExpression(v)) {
      if (v.length > RULE_LIMITS.exprLength) throw new Error(`${label}里的规则「${v.slice(0, 20)}…」太长（最多 ${RULE_LIMITS.exprLength} 字）`);
      try {
        parseExpression(v);
      } catch (err) {
        throw new Error(`${label}：${err instanceof Error ? err.message : String(err)}`);
      }
    } else if (v.length > maxLen) {
      throw new Error(`${label}「${v.slice(0, 20)}…」太长（最多 ${maxLen} 字）`);
    }
    if (!out.includes(v)) out.push(v);
  }
  if (out.length > max) throw new Error(`${label}最多 ${max} 项`);
  return out;
}

/** 文本形式的词表：按换行、逗号、顿号拆；规则串里的逗号不拆（规则串一行一条） */
function splitWordList(input: string): string[] {
  return input.split(/\n/).flatMap((line) => (isExpression(line) ? [line] : line.split(/[,，、；;]/)));
}

