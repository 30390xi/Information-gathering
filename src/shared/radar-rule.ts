/**
 * 信息雷达规则 DSL：前后端共用的类型、校验与「简单模式 ↔ 规则树」转换。
 *
 * 规则是一棵 JSON 树：
 *   - group：{ type: "group", op: "and" | "or", children: [...] }
 *   - 条件：keywords / regex / source / category / kind / tag / domain / lang / age / score
 *   - 任意节点都可以带 not: true 取反
 *
 * 文本条件作用于归一化后的文本（小写、全角转半角、繁体转简体），所以写「华为」也能命中「華為」。
 * 判定由服务端 JS 求值；SQL 只负责按规则推导出的「必要条件」缩小候选集（见 server/radar/rule-sql.ts）。
 */

export const RULE_LIMITS = {
  maxDepth: 5,
  maxNodes: 60,
  maxTermsPerCondition: 50,
  maxTermLength: 64,
  maxRegexLength: 80,
  maxValues: 100,
  maxHours: 24 * 365,
} as const;

export const TEXT_FIELDS = ["text", "title", "summary", "content", "author", "url"] as const;
export type TextField = (typeof TEXT_FIELDS)[number];

export const TEXT_FIELD_LABEL: Record<TextField, string> = {
  text: "标题+摘要+正文",
  title: "标题",
  summary: "摘要",
  content: "正文",
  author: "作者",
  url: "链接",
};

export type KeywordsCondition = { type: "keywords"; field: TextField; values: string[]; quantifier: "any" | "all"; not?: boolean };
export type RegexCondition = { type: "regex"; field: TextField; pattern: string; not?: boolean };
export type SetConditionType = "source" | "category" | "kind" | "tag" | "domain";
export type SetCondition = { type: SetConditionType; values: string[]; not?: boolean };
export type LangCondition = { type: "lang"; value: "zh" | "en"; not?: boolean };
export type AgeCondition = { type: "age"; maxHours: number; not?: boolean };
export type ScoreCondition = { type: "score"; min?: number; max?: number; not?: boolean };
export type RuleCondition = KeywordsCondition | RegexCondition | SetCondition | LangCondition | AgeCondition | ScoreCondition;
export type RuleGroup = { type: "group"; op: "and" | "or"; children: RuleNode[]; not?: boolean };
export type RuleNode = RuleGroup | RuleCondition;

export const CONDITION_TYPES = ["keywords", "regex", "source", "category", "kind", "tag", "domain", "lang", "age", "score"] as const;
export type ConditionType = (typeof CONDITION_TYPES)[number];

export const CONDITION_LABEL: Record<ConditionType, string> = {
  keywords: "关键词",
  regex: "正则",
  source: "信息源",
  category: "分类",
  kind: "内容形态",
  tag: "标签",
  domain: "域名",
  lang: "语言",
  age: "发布时效",
  score: "综合分",
};

const SET_TYPES = new Set<string>(["source", "category", "kind", "tag", "domain"]);
/** 能让规则「有指向」的条件：至少要有一个不取反的，否则规则会命中所有内容 */
const ANCHOR_TYPES = new Set<string>(["keywords", "regex", "source", "category", "kind", "tag", "domain"]);

export type RuleIssue = { path: string; message: string };

/**
 * 正则安全子集（与屏蔽词同一套口径）：≤80 字符，不允许反向引用、(? 开头的分组与嵌套量词，
 * 最多一个 * + ? { 量词，防止灾难性回溯拖死事件循环。
 */
export function isSafeRegex(pattern: string): boolean {
  if (!pattern || pattern.length > RULE_LIMITS.maxRegexLength || /\\[1-9]|\(\?/.test(pattern)) return false;
  const tokens = pattern.replace(/\\./g, "_").replace(/\[(?:\\.|[^\]\\])*\]/g, "_");
  // ? 也是量词：「.?.?.?…z」这类连续可选项同样会指数回溯
  if (/\)[*+?{]/.test(tokens) || (tokens.match(/[*+?{]/g)?.length ?? 0) > 1) return false;
  try {
    new RegExp(pattern, "i");
    return true;
  } catch {
    return false;
  }
}

function cleanList(value: unknown, maxLen: number, maxCount: number): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const v of value) {
    if (typeof v !== "string" && typeof v !== "number") continue;
    const s = String(v).trim().replace(/\s+/g, " ");
    if (!s || s.length > maxLen) continue;
    const key = s.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(s);
    if (out.length >= maxCount) break;
  }
  return out;
}

function finiteOr(v: unknown): number | undefined {
  if (v === null || v === undefined || v === "") return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}

/**
 * 校验并规整一棵规则树：去重、去空、裁剪长度；结构错误或超限返回问题列表。
 * 不会静默修正语义（比如把未知条件类型当成关键词），只做无损整理。
 */
export function validateRule(input: unknown): { ok: true; rule: RuleNode } | { ok: false; errors: RuleIssue[] } {
  const errors: RuleIssue[] = [];
  let nodes = 0;

  const visit = (raw: unknown, path: string, depth: number): RuleNode | null => {
    nodes += 1;
    if (nodes > RULE_LIMITS.maxNodes) {
      if (nodes === RULE_LIMITS.maxNodes + 1) errors.push({ path, message: `规则节点过多（最多 ${RULE_LIMITS.maxNodes} 个）` });
      return null;
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      errors.push({ path, message: "节点必须是对象" });
      return null;
    }
    const node = raw as Record<string, unknown>;
    const not = node.not === true ? { not: true as const } : {};
    const type = node.type;

    if (type === "group") {
      if (depth >= RULE_LIMITS.maxDepth) {
        errors.push({ path, message: `嵌套过深（最多 ${RULE_LIMITS.maxDepth} 层）` });
        return null;
      }
      const op = node.op === "or" ? "or" : node.op === "and" ? "and" : null;
      if (!op) {
        errors.push({ path, message: "分组的 op 只能是 and 或 or" });
        return null;
      }
      if (!Array.isArray(node.children) || node.children.length === 0) {
        errors.push({ path, message: "分组至少需要一个条件" });
        return null;
      }
      const children: RuleNode[] = [];
      node.children.forEach((child, i) => {
        const v = visit(child, `${path}.children[${i}]`, depth + 1);
        if (v) children.push(v);
      });
      return children.length ? { type: "group", op, children, ...not } : null;
    }

    if (type === "keywords") {
      const field = TEXT_FIELDS.includes(node.field as TextField) ? (node.field as TextField) : null;
      if (!field) {
        errors.push({ path, message: "关键词条件的 field 无效" });
        return null;
      }
      const values = cleanList(node.values, RULE_LIMITS.maxTermLength, RULE_LIMITS.maxTermsPerCondition);
      if (!values.length) {
        errors.push({ path, message: "关键词不能为空" });
        return null;
      }
      return { type: "keywords", field, values, quantifier: node.quantifier === "all" ? "all" : "any", ...not };
    }

    if (type === "regex") {
      const field = TEXT_FIELDS.includes(node.field as TextField) ? (node.field as TextField) : null;
      const pattern = typeof node.pattern === "string" ? node.pattern.trim() : "";
      if (!field) {
        errors.push({ path, message: "正则条件的 field 无效" });
        return null;
      }
      if (!isSafeRegex(pattern)) {
        errors.push({ path, message: "正则为空、无效或超出安全子集（≤80 字符，不支持反向引用、环视与嵌套量词）" });
        return null;
      }
      return { type: "regex", field, pattern, ...not };
    }

    if (typeof type === "string" && SET_TYPES.has(type)) {
      const values = cleanList(node.values, 120, RULE_LIMITS.maxValues);
      if (!values.length) {
        errors.push({ path, message: `${CONDITION_LABEL[type as ConditionType]}条件至少选一个值` });
        return null;
      }
      return { type: type as SetConditionType, values, ...not };
    }

    if (type === "lang") {
      if (node.value !== "zh" && node.value !== "en") {
        errors.push({ path, message: "语言只能是 zh 或 en" });
        return null;
      }
      return { type: "lang", value: node.value, ...not };
    }

    if (type === "age") {
      const hours = finiteOr(node.maxHours);
      if (hours === undefined || hours <= 0 || hours > RULE_LIMITS.maxHours) {
        errors.push({ path, message: `发布时效需在 1 到 ${RULE_LIMITS.maxHours} 小时之间` });
        return null;
      }
      return { type: "age", maxHours: Math.round(hours), ...not };
    }

    if (type === "score") {
      const min = finiteOr(node.min);
      const max = finiteOr(node.max);
      if (min === undefined && max === undefined) {
        errors.push({ path, message: "综合分条件至少填写下限或上限" });
        return null;
      }
      const clamp = (n: number | undefined) => (n === undefined ? undefined : Math.min(100, Math.max(0, n)));
      const out: ScoreCondition = { type: "score", ...not };
      if (min !== undefined) out.min = clamp(min);
      if (max !== undefined) out.max = clamp(max);
      return out;
    }

    errors.push({ path, message: `未知的条件类型：${String(type)}` });
    return null;
  };

  const rule = visit(input, "rule", 0);
  if (!rule && !errors.length) errors.push({ path: "rule", message: "规则为空" });
  if (rule && !errors.length && !hasAnchor(rule)) {
    errors.push({ path: "rule", message: "规则至少需要一个关键词、正则或来源/分类条件，否则会命中全部内容" });
  }
  return errors.length || !rule ? { ok: false, errors } : { ok: true, rule };
}

/** 规则里是否存在「不取反」的指向性条件（取反次数为偶数）。 */
export function hasAnchor(node: RuleNode, negated = false): boolean {
  const neg = negated !== Boolean(node.not);
  if (node.type === "group") return node.children.some((c) => hasAnchor(c, neg));
  return !neg && ANCHOR_TYPES.has(node.type);
}

/** 收集所有「正向」关键词（取反分支里的不算），用于高亮与生成默认搜索词。 */
export function positiveTerms(node: RuleNode, negated = false, out: string[] = []): string[] {
  const neg = negated !== Boolean(node.not);
  if (node.type === "group") {
    for (const c of node.children) positiveTerms(c, neg, out);
  } else if (node.type === "keywords" && !neg) {
    for (const v of node.values) if (!out.includes(v)) out.push(v);
  }
  return out;
}

/** 推荐的主动搜索词：取「任一」关键词；只有「全部」关键词时把它们拼成一句。 */
export function suggestQueries(node: RuleNode, max = 5): string[] {
  const any: string[] = [];
  const all: string[][] = [];
  const walk = (n: RuleNode, neg: boolean) => {
    const negated = neg !== Boolean(n.not);
    if (n.type === "group") n.children.forEach((c) => walk(c, negated));
    else if (n.type === "keywords" && !negated) {
      if (n.quantifier === "all") all.push(n.values.map((v) => v.replace(/\*$/, "")));
      else any.push(...n.values.map((v) => v.replace(/\*$/, "")));
    }
  };
  walk(node, false);
  const allPhrase = all.flat().join(" ").trim();
  const queries = any.length ? any.map((q) => (allPhrase ? `${q} ${allPhrase}` : q)) : allPhrase ? [allPhrase] : [];
  return [...new Set(queries.map((q) => q.trim()).filter(Boolean))].slice(0, max);
}

/* ------------------------------------------------------------------ *
 * 简单模式：大多数监控只需要「任一 / 全部 / 排除」三组关键词
 * ------------------------------------------------------------------ */

export type SimpleRule = {
  anyKeywords: string[];
  allKeywords: string[];
  excludeKeywords: string[];
  /** 匹配范围：只看标题，或标题+摘要+正文 */
  field: "title" | "text";
  /** 只要发布后多少小时内的内容；null 表示不限 */
  maxAgeHours: number | null;
  lang: "all" | "zh" | "en";
  minScore: number | null;
};

export const EMPTY_SIMPLE_RULE: SimpleRule = {
  anyKeywords: [],
  allKeywords: [],
  excludeKeywords: [],
  field: "text",
  maxAgeHours: 72,
  lang: "all",
  minScore: null,
};

export function simpleToRule(s: SimpleRule): RuleNode {
  const children: RuleNode[] = [];
  if (s.anyKeywords.length) children.push({ type: "keywords", field: s.field, values: s.anyKeywords, quantifier: "any" });
  if (s.allKeywords.length) children.push({ type: "keywords", field: s.field, values: s.allKeywords, quantifier: "all" });
  // 排除词总在全文里找：标题干净但正文是招聘/广告的照样要排除
  if (s.excludeKeywords.length) children.push({ type: "keywords", field: "text", values: s.excludeKeywords, quantifier: "any", not: true });
  if (s.maxAgeHours) children.push({ type: "age", maxHours: s.maxAgeHours });
  if (s.lang !== "all") children.push({ type: "lang", value: s.lang });
  if (s.minScore !== null && s.minScore > 0) children.push({ type: "score", min: s.minScore });
  return { type: "group", op: "and", children };
}

/** 规则树能否无损还原成简单模式；不能则返回 null（编辑器改用高级模式打开）。 */
export function ruleToSimple(input: RuleNode): SimpleRule | null {
  // 单独一个（不取反的）条件等价于只含它的「全部满足」分组，比如接口直接提交的 { type: "keywords", ... }
  const rule: RuleNode = input.type === "group" ? input : input.not ? input : { type: "group", op: "and", children: [input] };
  if (rule.type !== "group" || rule.op !== "and" || rule.not) return null;
  const s: SimpleRule = { ...EMPTY_SIMPLE_RULE, anyKeywords: [], allKeywords: [], excludeKeywords: [], maxAgeHours: null };
  let field: "title" | "text" | null = null;
  const seen = new Set<string>();
  for (const c of rule.children) {
    if (c.type === "keywords") {
      const slot = c.not ? "exclude" : c.quantifier;
      if (seen.has(slot)) return null;
      seen.add(slot);
      if (c.not) {
        if (c.field !== "text" || c.quantifier !== "any") return null;
        s.excludeKeywords = [...c.values];
        continue;
      }
      if (c.field !== "title" && c.field !== "text") return null;
      if (field && field !== c.field) return null;
      field = c.field;
      if (c.quantifier === "any") s.anyKeywords = [...c.values];
      else s.allKeywords = [...c.values];
    } else if (c.type === "age" && !c.not && !seen.has("age")) {
      seen.add("age");
      s.maxAgeHours = c.maxHours;
    } else if (c.type === "lang" && !c.not && !seen.has("lang")) {
      seen.add("lang");
      s.lang = c.value;
    } else if (c.type === "score" && !c.not && c.max === undefined && c.min !== undefined && !seen.has("score")) {
      seen.add("score");
      s.minScore = c.min;
    } else {
      return null;
    }
  }
  if (!s.anyKeywords.length && !s.allKeywords.length) return null;
  s.field = field ?? "text";
  return s;
}

/* ------------------------------------------------------------------ *
 * 来源范围
 * ------------------------------------------------------------------ */

export type SourceScope = { mode: "all" | "include" | "exclude"; ids: string[] };

export function normalizeScope(input: unknown): SourceScope {
  const raw = input && typeof input === "object" ? (input as Record<string, unknown>) : {};
  const mode = raw.mode === "include" || raw.mode === "exclude" ? raw.mode : "all";
  const ids = cleanList(raw.ids, 80, 200).filter((id) => /^[a-z0-9:_.*-]+$/i.test(id));
  return { mode: mode === "all" || ids.length ? mode : "all", ids: mode === "all" ? [] : ids };
}

/** 来源 id 匹配，支持结尾通配：rss-* 命中所有 RSS 源。 */
export function sourceIdMatches(sourceId: string, pattern: string): boolean {
  if (pattern.endsWith("*")) return sourceId.startsWith(pattern.slice(0, -1));
  return sourceId === pattern;
}

export function scopeAllows(scope: SourceScope, sourceId: string): boolean {
  if (scope.mode === "all") return true;
  const hit = scope.ids.some((p) => sourceIdMatches(sourceId, p));
  return scope.mode === "include" ? hit : !hit;
}
