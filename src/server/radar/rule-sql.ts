/**
 * 规则 → SQL 候选条件编译器。
 *
 * 目标不是在 SQL 里复刻规则，而是推导出一个**必要条件**（命中规则的内容一定满足它），
 * 用全文索引和普通索引把候选集从几万条缩到几十条，再交给 JS 求值器（rule.ts）裁决。
 *
 * 每个片段都标记 exact：
 *   - exact=true：SQL 与 JS 结论完全相同（来源、分类、形态、标签、综合分、语言）；
 *   - exact=false：只是放宽的近似（全文索引的子串匹配不管词边界、时效有浮点误差）。
 * 取反只能作用于 exact 片段；对近似片段取反会漏掉真正命中的内容，所以退化成 TRUE（不加约束）。
 */
import { normalizeScope, type RuleNode, type SourceScope, type TextField } from "../../shared/radar-rule.ts";
import type { SqlValue } from "../db.ts";
import { compileTerm } from "./text.ts";

export type SqlFrag = { sql: string; params: SqlValue[]; exact: boolean };

/** TRUE：不加约束。它本身是个近似（对它取反没有意义）。 */
const TRUE: SqlFrag = { sql: "1", params: [], exact: false };

function isTrue(f: SqlFrag): boolean {
  return f.sql === "1";
}

/** trigram 分词至少要 3 个字符才能用索引；更短的词交给 JS。 */
export const FTS_MIN_CHARS = 3;

export function ftsPhrase(norm: string): string {
  // FTS5 不接受 NUL 等控制字符（会报 unterminated string）
  return `"${norm.replace(/[\u0000-\u001f]/g, " ").replace(/"/g, '""')}"`;
}

function ftsUsable(norm: string): boolean {
  return [...norm].length >= FTS_MIN_CHARS;
}

function ftsColumn(field: TextField): "title" | "body" | null | undefined {
  if (field === "title") return "title";
  if (field === "summary" || field === "content") return "body";
  if (field === "text") return null; // 不限列
  return undefined; // author / url 不进全文索引
}

function ftsFrag(match: string): SqlFrag {
  return { sql: "i.id IN (SELECT rowid FROM items_fts WHERE items_fts MATCH ?)", params: [match], exact: false };
}

function sourceFrag(patterns: string[]): SqlFrag {
  const exact: string[] = [];
  const prefixes: string[] = [];
  for (const p of patterns) {
    if (p.endsWith("*")) prefixes.push(p.slice(0, -1));
    else exact.push(p);
  }
  const parts: string[] = [];
  const params: SqlValue[] = [];
  if (exact.length) {
    parts.push(`i.source_id IN (${exact.map(() => "?").join(",")})`);
    params.push(...exact);
  }
  for (const p of prefixes) {
    // substr 比较区分大小写，与 JS 的 startsWith 一致（LIKE 不区分大小写，取反时会漏）
    parts.push("substr(i.source_id, 1, ?) = ?");
    params.push([...p].length, p);
  }
  return { sql: parts.length > 1 ? `(${parts.join(" OR ")})` : parts[0] ?? "0", params, exact: true };
}

function negate(f: SqlFrag): SqlFrag {
  if (!f.exact || isTrue(f)) return TRUE;
  return { sql: `NOT (${f.sql})`, params: f.params, exact: true };
}

function and(frags: SqlFrag[]): SqlFrag {
  const real = frags.filter((f) => !isTrue(f));
  if (!real.length) return TRUE;
  const exact = real.length === frags.length && real.every((f) => f.exact);
  if (real.length === 1) return { ...real[0]!, exact };
  return { sql: `(${real.map((f) => f.sql).join(" AND ")})`, params: real.flatMap((f) => f.params), exact };
}

function or(frags: SqlFrag[]): SqlFrag {
  if (!frags.length || frags.some(isTrue)) return TRUE;
  if (frags.length === 1) return frags[0]!;
  return { sql: `(${frags.map((f) => f.sql).join(" OR ")})`, params: frags.flatMap((f) => f.params), exact: frags.every((f) => f.exact) };
}

export function compileRuleSql(node: RuleNode): SqlFrag {
  const base = compileBaseSql(node);
  return node.not ? negate(base) : base;
}

function compileBaseSql(node: RuleNode): SqlFrag {
  switch (node.type) {
    case "group": {
      const children = node.children.map(compileRuleSql);
      return node.op === "and" ? and(children) : or(children);
    }
    case "keywords": {
      const column = ftsColumn(node.field);
      if (column === undefined) return TRUE;
      const norms = node.values.map((v) => compileTerm(v)?.norm ?? "").filter(Boolean);
      const usable = norms.filter(ftsUsable);
      const phrase = (n: string) => (column ? `${column} : ${ftsPhrase(n)}` : ftsPhrase(n));
      if (node.quantifier === "all") {
        // 「全部」：可用索引的词都必须出现；短词交给 JS
        if (!usable.length) return TRUE;
        return ftsFrag(usable.map(phrase).join(" AND "));
      }
      // 「任一」：只要有一个词用不了索引，就无法用索引表达「任一」
      if (!norms.length || usable.length !== norms.length) return TRUE;
      return ftsFrag(usable.map(phrase).join(" OR "));
    }
    case "regex":
    case "domain":
      return TRUE;
    case "source":
      return sourceFrag(node.values);
    case "category":
    case "kind": {
      const values = node.values.map((v) => v.toLowerCase());
      return {
        sql: `LOWER(COALESCE(i.${node.type}, '')) IN (${values.map(() => "?").join(",")})`,
        params: values,
        exact: true,
      };
    }
    case "tag": {
      const values = node.values.map((v) => v.toLowerCase());
      return {
        sql: `EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(i.tags) THEN i.tags ELSE '[]' END) je WHERE LOWER(CAST(je.value AS TEXT)) IN (${values.map(() => "?").join(",")}))`,
        params: values,
        // LOWER 只折叠 ASCII、json_each 还会匹配数字标签，与 JS 不完全一致：只作近似，不允许取反
        exact: false,
      };
    }
    case "lang":
      return { sql: node.value === "zh" ? "is_zh(i.title) = 1" : "is_zh(i.title) = 0", params: [], exact: true };
    case "age":
      // 放宽 1 分钟，避免浮点误差把边界上的内容挡掉；最终由 JS 精确判断
      return {
        sql: "(i.published_at IS NULL OR julianday(i.first_seen_at) - julianday(i.published_at) <= ? OR julianday(i.published_at) IS NULL)",
        params: [(node.maxHours + 1 / 60) / 24],
        exact: false,
      };
    case "score": {
      const parts: string[] = [];
      const params: SqlValue[] = [];
      if (node.min !== undefined) {
        parts.push("i.score >= ?");
        params.push(node.min);
      }
      if (node.max !== undefined) {
        parts.push("i.score <= ?");
        params.push(node.max);
      }
      return { sql: parts.length > 1 ? `(${parts.join(" AND ")})` : parts[0] ?? "1", params, exact: true };
    }
  }
}

export function compileScopeSql(scope: SourceScope): SqlFrag {
  const s = normalizeScope(scope);
  if (s.mode === "all") return TRUE;
  const frag = sourceFrag(s.ids);
  return s.mode === "include" ? frag : negate(frag);
}

export const CANDIDATE_COLUMNS =
  "i.id, i.source_id, i.title, i.summary, i.content, i.author, i.url, i.category, i.kind, i.tags, i.score, i.published_at, i.first_seen_at, i.title_key, i.image_url";

export type CandidateQuery = { sql: string; params: SqlValue[]; usesIndex: boolean; exact: boolean };

/**
 * 回测 / 检索用的候选查询：时间窗 + 来源范围 + 规则必要条件，按时间倒序取前 limit 条。
 * excludeSearch=true 时排除主动搜索落库的内容（个人空间看不到别人的搜索结果）。
 */
export function buildCandidateQuery(
  rule: RuleNode,
  opts: { scope?: SourceScope; sinceIso?: string | null; limit: number; excludeSearch?: boolean },
): CandidateQuery {
  const where: SqlFrag[] = [{ sql: "i.status != 'ignored'", params: [], exact: true }];
  if (opts.sinceIso) where.push({ sql: "COALESCE(i.published_at, i.first_seen_at) >= ?", params: [opts.sinceIso], exact: true });
  if (opts.excludeSearch) where.push({ sql: "i.source_id NOT LIKE 'search-%'", params: [], exact: true });
  if (opts.scope) where.push(compileScopeSql(opts.scope));
  const ruleFrag = compileRuleSql(rule);
  where.push(ruleFrag);
  const combined = and(where);
  return {
    sql: `SELECT ${CANDIDATE_COLUMNS} FROM items i WHERE ${combined.sql} ORDER BY COALESCE(i.published_at, i.first_seen_at) DESC, i.id DESC LIMIT ?`,
    params: [...combined.params, Math.max(1, Math.floor(opts.limit))],
    usesIndex: !isTrue(ruleFrag),
    exact: ruleFrag.exact,
  };
}
