/**
 * 规则求值器（JS）：规则是否命中的唯一裁决者。
 *
 * SQL 只用来缩小候选集（rule-sql.ts），最终结论一律以这里为准，
 * 所以「回测」「实时匹配」「检索」三条路径对同一条内容的判断永远一致。
 */
import { scopeAllows, sourceIdMatches, type RuleNode, type SourceScope, type TextField } from "../../shared/radar-rule.ts";
import { compileTerm, domainMatches, findTerm, hasTerm, hostOf, isZh, normText, type CompiledTerm } from "./text.ts";

/** 正文参与匹配与建索引的长度上限（两边必须一致，否则 SQL 召回会漏掉 JS 能命中的内容） */
export const CONTENT_CAP = 5000;

export type RadarDoc = {
  id: number;
  sourceId: string;
  title: string;
  summary: string;
  content: string;
  author: string;
  url: string;
  category: string | null;
  kind: string | null;
  tags: string[];
  score: number;
  publishedAt: string | null;
  /** 雷达第一次看到它的时间（items.first_seen_at）；时效条件按「看到时距发布多久」判断 */
  seenAt: string | null;
  titleKey?: string | null;
  imageUrl?: string | null;
};

type PlainField = Exclude<TextField, "text">;

/** 一条内容的只读视图：归一化结果按字段懒计算并缓存，多个规则共用。 */
export class DocView {
  readonly doc: RadarDoc;
  private normCache = new Map<PlainField, string>();
  private hostCache: string | null = null;
  private zhCache: boolean | null = null;
  private tagCache: Set<string> | null = null;

  constructor(doc: RadarDoc) {
    this.doc = doc;
  }

  text(field: PlainField): string {
    let v = this.normCache.get(field);
    if (v === undefined) {
      const raw =
        field === "title" ? this.doc.title
        : field === "summary" ? this.doc.summary
        : field === "content" ? (this.doc.content ?? "").slice(0, CONTENT_CAP)
        : field === "author" ? this.doc.author
        : this.doc.url;
      v = normText(raw);
      this.normCache.set(field, v);
    }
    return v;
  }

  /** text 字段按标题、摘要、正文分别匹配（不拼接，避免跨字段拼出原文没有的词） */
  texts(field: TextField): string[] {
    if (field === "text") return [this.text("title"), this.text("summary"), this.text("content")];
    return [this.text(field)];
  }

  host(): string {
    if (this.hostCache === null) this.hostCache = hostOf(this.doc.url);
    return this.hostCache;
  }

  zh(): boolean {
    if (this.zhCache === null) this.zhCache = isZh(this.doc.title);
    return this.zhCache;
  }

  tags(): Set<string> {
    if (!this.tagCache) this.tagCache = new Set(this.doc.tags.map((t) => String(t).toLowerCase()));
    return this.tagCache;
  }
}

type Evaluated = { ok: boolean; terms: string[] };
type NodeFn = (view: DocView) => Evaluated;

const FAIL: Evaluated = { ok: false, terms: [] };
const PASS: Evaluated = { ok: true, terms: [] };

function hoursBetween(fromIso: string | null, toIso: string | null): number | null {
  const from = fromIso ? Date.parse(fromIso) : NaN;
  const to = toIso ? Date.parse(toIso) : Date.now();
  if (Number.isNaN(from) || Number.isNaN(to)) return null;
  return (to - from) / 3_600_000;
}

function compileNode(node: RuleNode): NodeFn {
  const base = compileBase(node);
  if (!node.not) return base;
  return (view) => (base(view).ok ? FAIL : PASS);
}

function compileBase(node: RuleNode): NodeFn {
  switch (node.type) {
    case "group": {
      const children = node.children.map(compileNode);
      if (node.op === "and") {
        return (view) => {
          const terms: string[] = [];
          for (const child of children) {
            const r = child(view);
            if (!r.ok) return FAIL;
            terms.push(...r.terms);
          }
          return { ok: true, terms };
        };
      }
      return (view) => {
        // OR 不短路：把所有命中的分支都记下来，高亮才完整
        const terms: string[] = [];
        let ok = false;
        for (const child of children) {
          const r = child(view);
          if (r.ok) {
            ok = true;
            terms.push(...r.terms);
          }
        }
        return ok ? { ok, terms } : FAIL;
      };
    }
    case "keywords": {
      const terms = node.values.map(compileTerm).filter((t): t is CompiledTerm => Boolean(t));
      const field = node.field;
      if (!terms.length) return () => FAIL;
      if (node.quantifier === "all") {
        return (view) => {
          const texts = view.texts(field);
          for (const term of terms) if (!texts.some((t) => hasTerm(t, term))) return FAIL;
          return { ok: true, terms: terms.map((t) => t.raw) };
        };
      }
      return (view) => {
        const texts = view.texts(field);
        const hit = terms.filter((term) => texts.some((t) => hasTerm(t, term)));
        return hit.length ? { ok: true, terms: hit.map((t) => t.raw) } : FAIL;
      };
    }
    case "regex": {
      let re: RegExp | null = null;
      try {
        re = new RegExp(node.pattern, "i");
      } catch {
        re = null;
      }
      const field = node.field;
      return (view) => {
        if (!re) return FAIL;
        for (const text of view.texts(field)) {
          const m = re.exec(text);
          if (m) return { ok: true, terms: m[0] ? [m[0]] : [] };
        }
        return FAIL;
      };
    }
    case "source": {
      const patterns = node.values;
      return (view) => (patterns.some((p) => sourceIdMatches(view.doc.sourceId, p)) ? PASS : FAIL);
    }
    case "category":
    case "kind": {
      const set = new Set(node.values.map((v) => v.toLowerCase()));
      const key = node.type;
      return (view) => (set.has(String(view.doc[key] ?? "").toLowerCase()) ? PASS : FAIL);
    }
    case "tag": {
      const wanted = node.values.map((v) => v.toLowerCase());
      return (view) => {
        const tags = view.tags();
        return wanted.some((w) => tags.has(w)) ? PASS : FAIL;
      };
    }
    case "domain": {
      const domains = node.values;
      return (view) => {
        const host = view.host();
        return domains.some((d) => domainMatches(host, d)) ? PASS : FAIL;
      };
    }
    case "lang": {
      const wantZh = node.value === "zh";
      return (view) => (view.zh() === wantZh ? PASS : FAIL);
    }
    case "age": {
      const max = node.maxHours;
      return (view) => {
        const age = hoursBetween(view.doc.publishedAt, view.doc.seenAt);
        // 没有发布时间（或解析失败）时按「刚发布」处理：宁可多报，不让无时间的源永远沉默
        return age === null || age <= max ? PASS : FAIL;
      };
    }
    case "score": {
      const { min, max } = node;
      return (view) => {
        const s = view.doc.score;
        if (min !== undefined && s < min) return FAIL;
        if (max !== undefined && s > max) return FAIL;
        return PASS;
      };
    }
  }
}

export type CompiledRule = {
  /** 命中返回命中的词（可能为空数组）；未命中返回 null */
  match(view: DocView): string[] | null;
};

export function compileRule(rule: RuleNode): CompiledRule {
  const fn = compileNode(rule);
  return {
    match(view) {
      const r = fn(view);
      return r.ok ? [...new Set(r.terms)] : null;
    },
  };
}

/** 监控任务 = 来源范围 + 规则；来源范围先判，省掉不必要的文本匹配。 */
export function matchesMonitor(view: DocView, scope: SourceScope, rule: CompiledRule, bypassScope = false): string[] | null {
  if (!bypassScope && !scopeAllows(scope, view.doc.sourceId)) return null;
  return rule.match(view);
}

/** 把命中词编译成高亮用的匹配器（正则命中的子串也能高亮）。 */
export function termsForHighlight(raw: readonly string[]): CompiledTerm[] {
  const out: CompiledTerm[] = [];
  const seen = new Set<string>();
  for (const r of raw) {
    const t = compileTerm(r);
    if (!t || seen.has(t.norm)) continue;
    seen.add(t.norm);
    out.push(t);
  }
  return out;
}

/** 检索排序用的相关度：标题命中权重最高，其次摘要、正文，再叠加新鲜度。 */
export function relevanceScore(view: DocView, terms: readonly CompiledTerm[], nowMs = Date.now()): number {
  let score = 0;
  for (const term of terms) {
    score += findTerm(view.text("title"), term, 8).length * 6;
    score += findTerm(view.text("summary"), term, 8).length * 2;
    score += Math.min(findTerm(view.text("content"), term, 20).length, 10) * 0.5;
  }
  const t = Date.parse(view.doc.publishedAt ?? view.doc.seenAt ?? "");
  if (!Number.isNaN(t)) {
    const days = Math.max(0, (nowMs - t) / 86_400_000);
    score += 6 / (1 + days / 3);
  }
  return Math.round(score * 100) / 100;
}
