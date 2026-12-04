import assert from "node:assert/strict";
import { after, before, test } from "node:test";

process.env.DATABASE_PATH = ":memory:";
process.env.SITE_MODE = "selfhost";
process.env.ADMIN_TOKEN = "";

const { migrate, run, all, closeDb } = await import("../src/server/db.ts");
const { syncSearchIndex } = await import("../src/server/radar/fts.ts");
const { buildCandidateQuery, compileRuleSql } = await import("../src/server/radar/rule-sql.ts");
const { compileRule, DocView, CONTENT_CAP } = await import("../src/server/radar/rule.ts");
const { rowToDoc } = await import("../src/server/radar/matcher.ts");
const { validateRule, simpleToRule, ruleToSimple, suggestQueries, positiveTerms, hasAnchor, normalizeScope, scopeAllows } = await import("../src/shared/radar-rule.ts");
type RuleNode = import("../src/shared/radar-rule.ts").RuleNode;

const HOUR = 3_600_000;
const now = Date.now();
const iso = (ms: number) => new Date(ms).toISOString();

type Seed = {
  source: string; title: string; summary?: string; content?: string; author?: string; url: string;
  category?: string | null; kind?: string | null; tags?: string[]; score?: number; pubAgoH?: number | null; seenAgoH?: number;
};

const CORPUS: Seed[] = [
  { source: "rss-qbitai", title: "华为发布 Mate 80 系列，麒麟芯片回归", summary: "发布会现场", url: "https://www.qbitai.com/a1", category: "tech", kind: "info", tags: ["华为", "手机"], score: 72, pubAgoH: 2 },
  { source: "rss-gnews", title: "華為新品發佈會定檔", summary: "繁體報道", url: "https://news.example.tw/b1", category: "tech", kind: "news", score: 60, pubAgoH: 5 },
  { source: "search-gnews", title: "小米汽车 SU7 宣布降价", summary: "官方宣布调价", url: "https://auto.example.com/c1", category: "finance", kind: "info", score: 58, pubAgoH: 1 },
  { source: "rss-hn", title: "OpenAI releases GPT-5 with new reasoning", summary: "The model said to be faster", url: "https://openai.com/blog/gpt5", category: "ai", kind: "info", tags: ["AI"], score: 80, pubAgoH: 30 },
  { source: "rss-hn", title: "Maintainers said the release is stable", summary: "no relation to artificial intelligence", url: "https://example.org/said", category: "dev", kind: "info", score: 40, pubAgoH: 200 },
  { source: "v2ex-free", title: "【福利】送 5 个 ChatGPT 兑换码", summary: "先到先得", url: "https://v2ex.com/t/1", category: "ai", kind: "freebie", score: 90, pubAgoH: 0.5 },
  { source: "rss-36kr", title: "国产AI芯片融资 10 亿元", summary: "", content: "正文".repeat(10) + "寒武纪 与 华为昇腾 竞争", url: "https://36kr.com/p/9", category: "finance", kind: "info", score: 65, pubAgoH: 12 },
  { source: "rss-36kr", title: "招聘：AI 产品经理", summary: "华为 背景优先", url: "https://36kr.com/job/1", category: "other", kind: "info", score: 30, pubAgoH: 3 },
  { source: "github-trending", title: "gpt4o-mini wrapper released", summary: "a tiny cli", url: "https://github.com/foo/bar", category: "opensource", kind: "opensource", tags: ["cli"], score: 55, pubAgoH: null },
  { source: "rss-ithome", title: "苹果 iPhone 18 曝光", summary: "供应链消息称", url: "https://www.ithome.com/x/1", category: null, kind: null, score: 50, pubAgoH: 48 },
  { source: "rss-ithome", title: "华为云 降价 50%", summary: "对象存储", url: "https://www.ithome.com/x/2", category: "cloud", kind: "deal", tags: ["云"], score: 66, pubAgoH: 6 },
  { source: "weibo-x", title: "ＡＩ 全角标题测试", summary: "全角字母", url: "https://m.weibo.cn/1", category: "other", kind: "info", score: 20, pubAgoH: 1 },
  { source: "rss-long", title: "长正文测试", summary: "摘要", content: "x".repeat(CONTENT_CAP + 50) + " 截断后才出现的词 ", url: "https://long.example.com/1", category: "other", kind: "info", score: 10, pubAgoH: 1 },
  { source: "rss-bound", title: "Mate80 连写测试", summary: "", url: "https://bound.example.com/1", category: "tech", kind: "info", score: 45, pubAgoH: 4 },
];

before(() => {
  migrate();
  for (const [i, s] of CORPUS.entries()) {
    const seen = now - (s.seenAgoH ?? 0) * HOUR;
    run(
      `INSERT INTO items (source_id, external_id, url, url_key, title, summary, content, author, category, kind, tags, score, published_at, first_seen_at, last_seen_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      s.source, "e" + i, s.url, s.url.replace(/^https?:\/\//, ""), s.title, s.summary ?? "", s.content ?? null, s.author ?? null,
      s.category ?? null, s.kind ?? null, JSON.stringify(s.tags ?? []), s.score ?? 50,
      s.pubAgoH === null || s.pubAgoH === undefined ? null : iso(now - s.pubAgoH * HOUR), iso(seen), iso(seen),
    );
  }
  while (syncSearchIndex(100)) { /* drain */ }
});

after(() => closeDb());

type Row = Parameters<typeof rowToDoc>[0];
function allDocs() {
  return all<Row>("SELECT i.id, i.source_id, i.title, i.summary, i.content, i.author, i.url, i.category, i.kind, i.tags, i.score, i.published_at, i.first_seen_at, i.title_key, i.image_url FROM items i").map(rowToDoc);
}
function jsMatch(rule: RuleNode): number[] {
  const c = compileRule(rule);
  return allDocs().filter((d) => c.match(new DocView(d))).map((d) => d.id).sort((a, b) => a - b);
}
function sqlCandidates(rule: RuleNode): { ids: number[]; exact: boolean } {
  const q = buildCandidateQuery(rule, { limit: 10_000 });
  return { ids: all<{ id: number }>(q.sql, ...q.params).map((r) => r.id).sort((a, b) => a - b), exact: q.exact };
}
function titlesOf(ids: number[]): string[] {
  return ids.map((id) => all<{ title: string }>("SELECT title FROM items WHERE id = ?", id)[0]!.title);
}
const kw = (values: string[], extra: Partial<{ field: string; quantifier: string; not: boolean }> = {}): RuleNode =>
  ({ type: "keywords", field: "text", quantifier: "any", values, ...extra }) as RuleNode;

test("validateRule：规整关键词、拒绝空规则/未知类型/过深嵌套/危险正则/无指向规则", () => {
  const ok = validateRule({ type: "keywords", field: "title", values: [" 华为 ", "华为", "", "小米"], quantifier: "any" });
  assert.ok(ok.ok);
  if (ok.ok) assert.deepEqual((ok.rule as { values: string[] }).values, ["华为", "小米"]);

  assert.equal(validateRule(null).ok, false);
  assert.equal(validateRule({ type: "magic" }).ok, false);
  assert.equal(validateRule({ type: "keywords", field: "title", values: [] }).ok, false);
  assert.equal(validateRule({ type: "regex", field: "title", pattern: "(a+)+$" }).ok, false, "嵌套量词要拒绝");
  assert.equal(validateRule({ type: "regex", field: "title", pattern: "(?=x)" }).ok, false, "环视要拒绝");
  assert.equal(validateRule({ type: "regex", field: "title", pattern: "华为|小米" }).ok, true);

  let deep: unknown = kw(["a"]);
  for (let i = 0; i < 6; i += 1) deep = { type: "group", op: "and", children: [deep] };
  assert.equal(validateRule(deep).ok, false, "超过 5 层要拒绝");

  const onlyAge = validateRule({ type: "group", op: "and", children: [{ type: "age", maxHours: 24 }] });
  assert.equal(onlyAge.ok, false, "只有时效条件会命中全部内容");
  const onlyNegative = validateRule({ type: "group", op: "and", children: [kw(["招聘"], { not: true })] });
  assert.equal(onlyNegative.ok, false, "只有排除词也会命中全部内容");
  const doubleNeg = validateRule({ type: "group", op: "and", not: true, children: [kw(["招聘"], { not: true })] });
  assert.equal(doubleNeg.ok, true, "双重取反是正向条件");
  assert.equal(hasAnchor({ type: "source", values: ["rss-*"] }), true);
});

test("简单模式与规则树可以互相还原；推荐搜索词取「任一」关键词并拼上「全部」关键词", () => {
  const simple = { anyKeywords: ["华为", "小米"], allKeywords: ["发布"], excludeKeywords: ["招聘"], field: "title" as const, maxAgeHours: 48, lang: "zh" as const, minScore: 40 };
  const rule = simpleToRule(simple);
  assert.ok(validateRule(rule).ok);
  assert.deepEqual(ruleToSimple(rule), simple);
  assert.deepEqual(suggestQueries(rule), ["华为 发布", "小米 发布"]);
  assert.deepEqual(positiveTerms(rule), ["华为", "小米", "发布"]);
  assert.equal(ruleToSimple({ type: "group", op: "or", children: [kw(["a"])] }), null, "OR 根节点只能用高级模式");
  assert.deepEqual(ruleToSimple(kw(["华为"], { field: "title" }))?.anyKeywords, ["华为"], "单个关键词条件也能用简单模式打开");
  assert.equal(ruleToSimple(kw(["华为"], { not: true })), null, "单独的排除条件不是合法的简单规则");
});

test("来源范围：include/exclude 与结尾通配", () => {
  const scope = normalizeScope({ mode: "include", ids: ["rss-*", "v2ex-free", "bad id!"] });
  assert.deepEqual(scope.ids, ["rss-*", "v2ex-free"]);
  assert.equal(scopeAllows(scope, "rss-qbitai"), true);
  assert.equal(scopeAllows(scope, "search-gnews"), false);
  assert.equal(scopeAllows(normalizeScope({ mode: "exclude", ids: ["search-*"] }), "search-gnews"), false);
  assert.deepEqual(normalizeScope({ mode: "include", ids: [] }), { mode: "all", ids: [] }, "空 include 退化为全部");
});

test("JS 判定：繁简互通、全角归一、英文词边界、前缀通配、全部/任一、跨字段不拼词", () => {
  assert.deepEqual(titlesOf(jsMatch(kw(["华为发布"], { field: "title" }))), ["华为发布 Mate 80 系列，麒麟芯片回归"]);
  assert.ok(titlesOf(jsMatch(kw(["华为新品"]))).includes("華為新品發佈會定檔"), "简体关键词命中繁体标题");
  assert.ok(titlesOf(jsMatch(kw(["ai"], { field: "title" }))).includes("ＡＩ 全角标题测试"), "全角 ＡＩ 归一成 ai");
  const ai = titlesOf(jsMatch(kw(["ai"])));
  assert.ok(!ai.includes("Maintainers said the release is stable"), "ai 不能命中 said/maintainers");
  assert.ok(ai.includes("国产AI芯片融资 10 亿元"), "中英混排里的 AI 有边界");
  assert.ok(titlesOf(jsMatch(kw(["gpt*"]))).includes("gpt4o-mini wrapper released"), "前缀通配");
  assert.ok(!titlesOf(jsMatch(kw(["gpt"]))).includes("gpt4o-mini wrapper released"), "不带 * 时 gpt 不命中 gpt4o");
  assert.deepEqual(titlesOf(jsMatch(kw(["华为", "降价"], { quantifier: "all" }))), ["华为云 降价 50%"]);
  // 「80 系列」只在标题里连续出现；摘要开头的「发布会」不能和标题结尾拼成新词
  assert.equal(jsMatch(kw(["回归 发布会"])).length, 0, "text 字段按标题/摘要/正文分别匹配");
  assert.equal(jsMatch(kw(["截断后才出现的词"])).length, 0, "正文超过 CONTENT_CAP 的部分不参与匹配");
});

test("JS 判定：结构化条件（来源通配、分类、形态、标签、域名、语言、时效、分数）", () => {
  const src = titlesOf(jsMatch({ type: "source", values: ["rss-36kr"] }));
  assert.equal(src.length, 2);
  assert.equal(jsMatch({ type: "source", values: ["rss-*"] }).length, CORPUS.filter((c) => c.source.startsWith("rss-")).length);
  assert.deepEqual(titlesOf(jsMatch({ type: "category", values: ["cloud"] })), ["华为云 降价 50%"]);
  assert.ok(jsMatch({ type: "kind", values: ["freebie"] }).length === 1);
  assert.deepEqual(titlesOf(jsMatch({ type: "tag", values: ["ai"] })), ["OpenAI releases GPT-5 with new reasoning"], "标签不区分大小写");
  assert.deepEqual(titlesOf(jsMatch({ type: "domain", values: ["ithome.com"] })).length, 2);
  assert.equal(jsMatch({ type: "domain", values: ["home.com"] }).length, 0, "域名只做后缀整段匹配");
  const zh = jsMatch({ type: "group", op: "and", children: [{ type: "source", values: ["rss-hn"] }, { type: "lang", value: "en" }] });
  assert.equal(zh.length, 2);
  const fresh = titlesOf(jsMatch({ type: "group", op: "and", children: [{ type: "source", values: ["rss-hn"] }, { type: "age", maxHours: 48 }] }));
  assert.deepEqual(fresh, ["OpenAI releases GPT-5 with new reasoning"], "发布 200 小时后才被看到的旧帖不算新");
  assert.ok(titlesOf(jsMatch({ type: "group", op: "and", children: [{ type: "source", values: ["github-trending"] }, { type: "age", maxHours: 1 }] })).length === 1, "没有发布时间按新内容处理");
  assert.equal(jsMatch({ type: "score", min: 85 }).length, 1);
});

test("命中词：OR 分支全部记录，取反分支不记录，失败的 AND 分支不泄露", () => {
  const rule: RuleNode = {
    type: "group", op: "or", children: [
      { type: "group", op: "and", children: [kw(["华为"]), kw(["不存在的词"])] },
      kw(["降价", "芯片"]),
    ],
  };
  const c = compileRule(rule);
  const doc = allDocs().find((d) => d.title.startsWith("华为云"))!;
  assert.deepEqual(c.match(new DocView(doc)), ["降价"]);
  const neg = compileRule({ type: "group", op: "and", children: [kw(["降价"]), kw(["招聘"], { not: true })] });
  assert.deepEqual(neg.match(new DocView(doc)), ["降价"]);
});

test("SQL 候选：精确条件与 JS 完全一致，全文条件只放宽不遗漏", () => {
  const cases: RuleNode[] = [
    kw(["华为发布"], { field: "title" }),
    kw(["华为新品"]),
    kw(["华为", "降价"], { quantifier: "all" }),
    kw(["openai", "麒麟芯片"]),
    kw(["ai"]),
    kw(["gpt*"]),
    kw(["寒武纪"], { field: "content" }),
    { type: "source", values: ["rss-*"] },
    { type: "category", values: ["tech", "cloud"], not: true },
    { type: "group", op: "and", children: [{ type: "lang", value: "zh" }, { type: "score", min: 50, max: 70 }] },
    { type: "group", op: "and", children: [kw(["华为"]), { type: "kind", values: ["info"] }, kw(["招聘"], { not: true })] },
    { type: "group", op: "or", children: [kw(["小米汽车"]), { type: "tag", values: ["CLI"] }] },
    { type: "group", op: "and", not: true, children: [kw(["华为发布"])] },
  ];
  for (const rule of cases) {
    const js = jsMatch(rule);
    const sql = sqlCandidates(rule);
    for (const id of js) assert.ok(sql.ids.includes(id), `候选集遗漏了 #${id}：${JSON.stringify(rule)}`);
    if (sql.exact) assert.deepEqual(sql.ids, js, `exact 片段必须与 JS 一致：${JSON.stringify(rule)}`);
  }
  assert.equal(compileRuleSql(kw(["华为发布"])).exact, false, "全文索引片段是近似");
  assert.equal(compileRuleSql({ type: "source", values: ["a"] }).exact, true);
  assert.equal(compileRuleSql({ type: "group", op: "and", not: true, children: [kw(["华为发布"])] }).sql, "1", "对近似片段取反退化为不约束");
  assert.ok(buildCandidateQuery(kw(["华为发布"]), { limit: 10 }).usesIndex);
  assert.equal(buildCandidateQuery(kw(["华为"]), { limit: 10 }).usesIndex, false, "两个字的词用不了 trigram 索引");
});

test("SQL 候选（随机规则 400 组）：永远是 JS 判定结果的超集，标记 exact 时完全相等", () => {
  let seed = 20261203;
  const rnd = () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff;
  };
  const pick = <T,>(arr: readonly T[]): T => arr[Math.floor(rnd() * arr.length)]!;
  const words = ["华为", "华为发布", "華為", "降价", "小米汽车", "ai", "openai", "gpt*", "release", "芯片", "麒麟芯片", "招聘", "寒武纪", "mate 80", "mate80", "兑换码", "x"];
  const leaf = (): RuleNode => {
    const not = rnd() < 0.25 ? { not: true } : {};
    switch (Math.floor(rnd() * 9)) {
      case 0: case 1: case 2:
        return { type: "keywords", field: pick(["text", "title", "summary", "content", "author", "url"] as const), quantifier: pick(["any", "all"] as const), values: [pick(words), ...(rnd() < 0.4 ? [pick(words)] : [])], ...not };
      case 3: return { type: "source", values: [pick(["rss-*", "rss-hn", "search-gnews", "v2ex-free", "nope"])], ...not };
      case 4: return { type: pick(["category", "kind"] as const), values: [pick(["tech", "info", "cloud", "freebie", "finance", ""] as const) || "other"], ...not };
      case 5: return { type: "tag", values: [pick(["AI", "华为", "cli", "none"])], ...not };
      case 6: return { type: "lang", value: pick(["zh", "en"] as const), ...not };
      case 7: return { type: "age", maxHours: pick([1, 6, 48, 500]), ...not };
      default: return { type: "score", min: pick([0, 40, 60]), ...(rnd() < 0.5 ? { max: pick([70, 90]) } : {}), ...not };
    }
  };
  const tree = (depth: number): RuleNode => {
    if (depth >= 3 || rnd() < 0.35) return leaf();
    const n = 1 + Math.floor(rnd() * 3);
    return { type: "group", op: pick(["and", "or"] as const), children: Array.from({ length: n }, () => tree(depth + 1)), ...(rnd() < 0.2 ? { not: true } : {}) };
  };
  let exactCount = 0;
  for (let i = 0; i < 400; i += 1) {
    const rule = tree(0);
    const js = jsMatch(rule);
    const sql = sqlCandidates(rule);
    const missing = js.filter((id) => !sql.ids.includes(id));
    assert.deepEqual(missing, [], `第 ${i} 组规则候选集遗漏：${JSON.stringify(rule)}`);
    if (sql.exact) {
      exactCount += 1;
      assert.deepEqual(sql.ids, js, `第 ${i} 组 exact 规则不一致：${JSON.stringify(rule)}`);
    }
  }
  assert.ok(exactCount > 20, "随机规则里应有相当数量的精确片段被验证");
});
