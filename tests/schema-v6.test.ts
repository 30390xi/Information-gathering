import { freshDb } from "./setup.ts";
import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { all, closeDb, get, migrate, run } from "../src/server/db.ts";
import { createProject, listProjects, toProjectViews, validateProjectInput } from "../src/server/collect/projects.ts";
import { ingestItems } from "../src/server/collect/runner.ts";
import { saveArticle } from "../src/server/collect/content.ts";
import { getItemDetail, getMentionDetail, listItems, listMentions, projectStats, sourceUsage, updateMention } from "../src/server/queries.ts";

beforeEach(() => {
  freshDb();
});

/** 和迁移 v6 之前查询里用的 CASE 一模一样，用来核对 label 列 */
const EXPECTED_LABEL = `CASE
  WHEN COALESCE(manual_relevant, relevant, 1) = 0 THEN 'irrelevant'
  WHEN COALESCE(manual_sentiment, sentiment) IS NULL THEN 'pending'
  WHEN COALESCE(manual_sentiment, sentiment) >= 4 THEN 'positive'
  WHEN COALESCE(manual_sentiment, sentiment) <= 2 THEN 'negative'
  ELSE 'neutral' END`;

const mismatchedLabels = () => get<{ n: number }>(`SELECT COUNT(*) AS n FROM mentions WHERE label IS NOT (${EXPECTED_LABEL})`)!.n;
const labelOf = (id: number) => get<{ label: string }>("SELECT label FROM mentions WHERE id = ?", id)!.label;

test("升级到 v6：正文拆到 item_bodies，舆情回填标题指纹、来源与情感标签", () => {
  closeDb();
  migrate(5);
  const now = new Date().toISOString();
  run("INSERT INTO projects (id, name, created_at, updated_at) VALUES (1, '九寨沟', ?, ?)", now, now);
  const body = "九寨沟景区今日起恢复开放，游客需提前预约。".repeat(10);
  // [内容 id, 标题指纹, 来源, 正文, 原始数据]
  const items: [number, string, string, string, string][] = [
    [1, "九寨沟恢复开放", "so360", body, "{}"],
    [2, "九寨沟恢复开放", "bing", "", "{}"],
    [3, "九寨沟初雪", "weibo", "", '{"mid":"3"}'],
    [4, "", "so360", "", "{}"],
    [5, "门票", "so360", "", "{}"],
    [6, "排队", "so360", "", "{}"],
    [7, "停车", "so360", "", "{}"],
  ];
  for (const [id, fp, source, content, raw] of items) {
    run(
      `INSERT INTO items (id, url, url_key, title, content, source_id, first_seen_at, last_seen_at, title_fp, raw)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id, `https://a.com/${id}`, `a.com/${id}`, `标题${id}`, content, source, now, now, fp, raw,
    );
  }
  // [舆情 id（= 内容 id）, relevant, sentiment, manual_relevant, manual_sentiment, 期望标签]
  const cases: [number, number | null, number | null, number | null, number | null, string][] = [
    [1, null, null, null, null, "pending"],
    [2, 1, 5, null, null, "positive"],
    [3, 0, 5, null, null, "irrelevant"],
    [4, 0, 1, 1, null, "negative"], // 人工改回相关
    [5, 1, 5, null, 2, "negative"], // 人工改分
    [6, 1, 3, null, null, "neutral"],
    [7, 1, 5, 0, null, "irrelevant"], // 人工判不相关
  ];
  for (const [id, relevant, sentiment, manualRelevant, manualSentiment] of cases) {
    run(
      `INSERT INTO mentions (id, project_id, item_id, matched_at, published_at, updated_at, relevant, sentiment, manual_relevant, manual_sentiment)
       VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id, id, now, now, now, relevant, sentiment, manualRelevant, manualSentiment,
    );
  }

  migrate();
  // 升级到最新版本（v6 之后还有新的迁移）
  assert.ok(get<{ user_version: number }>("PRAGMA user_version")!.user_version >= 6);
  const itemCols = all<{ name: string }>("PRAGMA table_info(items)").map((c) => c.name);
  assert.ok(!itemCols.includes("content") && !itemCols.includes("raw"));
  assert.deepEqual(all<object>("SELECT item_id, content, raw FROM item_bodies ORDER BY item_id").map((r) => ({ ...r })), [
    { item_id: 1, content: body, raw: "{}" },
    { item_id: 3, content: "", raw: '{"mid":"3"}' },
  ]);
  const rows = all<{ id: number; title_fp: string; source_id: string; label: string }>("SELECT id, title_fp, source_id, label FROM mentions ORDER BY id");
  assert.deepEqual(
    rows.map((r) => [r.id, r.title_fp, r.source_id, r.label]),
    cases.map(([id, , , , , label]) => [id, items[id - 1]![1], items[id - 1]![2], label]),
  );
  assert.equal(getMentionDetail(1)!.content, body);
  assert.equal(getItemDetail(2)!.content, "");

  // 升级后：研判结果、人工校正一改，标签跟着变
  run("UPDATE mentions SET sentiment = 1 WHERE id = 1");
  assert.equal(labelOf(1), "negative");
  run("UPDATE mentions SET manual_relevant = 0 WHERE id = 1");
  assert.equal(labelOf(1), "irrelevant");
  run("UPDATE mentions SET manual_relevant = NULL, manual_sentiment = 4 WHERE id = 1");
  assert.equal(labelOf(1), "positive");
  assert.equal(mismatchedLabels(), 0);
});

test("情感标签列：新增、研判、人工校正、批量改动后始终和规则一致", () => {
  const p = createProject(validateProjectInput({ name: "九寨沟", keywords: ["九寨沟"] }));
  ingestItems({
    sourceId: "push",
    projectId: null,
    query: null,
    items: Array.from({ length: 12 }, (_, k) => ({ url: `https://x.com/${k}`, title: `九寨沟游客反馈第${k}条` })),
  });
  const ids = all<{ id: number }>("SELECT id FROM mentions WHERE project_id = ? ORDER BY id", p.id).map((r) => r.id);
  assert.equal(ids.length, 12);
  assert.ok(ids.every((id) => labelOf(id) === "pending"));

  // 插入时就带着研判结果（比如导入）也要算对
  const itemId = get<{ id: number }>("SELECT item_id AS id FROM mentions WHERE id = ?", ids[0]!)!.id;
  const p2 = createProject(validateProjectInput({ name: "黄龙", keywords: ["黄龙"] }));
  const now = new Date().toISOString();
  const inserted = run(
    "INSERT INTO mentions (project_id, item_id, matched_at, published_at, updated_at, relevant, sentiment) VALUES (?, ?, ?, ?, ?, 1, 2)",
    p2.id, itemId, now, now, now,
  ).lastInsertRowid;
  assert.equal(labelOf(inserted), "negative");

  // 用固定种子的伪随机数反复改四个字段：模拟 AI 研判与人工校正交替发生
  let seed = 20261205;
  const rand = (n: number) => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed % n;
  };
  const pick = <T>(xs: T[]) => xs[rand(xs.length)]!;
  for (let k = 0; k < 300; k += 1) {
    const id = pick(ids);
    switch (rand(4)) {
      case 0:
        run("UPDATE mentions SET relevant = ?, sentiment = ?, ai_status = 'done' WHERE id = ?", pick([null, 0, 1]), pick([null, 1, 2, 3, 4, 5]), id);
        break;
      case 1:
        updateMention(id, { manualScore: pick([null, 1, 2, 3, 4, 5]) });
        break;
      case 2:
        updateMention(id, { manualRelevant: pick([null, true, false]) });
        break;
      default:
        run("UPDATE mentions SET manual_sentiment = ?, manual_relevant = ? WHERE id = ?", pick([null, 1, 3, 5]), pick([null, 0, 1]), id);
    }
  }
  assert.equal(mismatchedLabels(), 0);

  // 统计按 label 列算，和逐条按规则算的结果一致
  const expected = { positive: 0, neutral: 0, negative: 0, pending: 0 };
  for (const r of all<{ label: string; n: number }>(`SELECT ${EXPECTED_LABEL} AS label, COUNT(*) AS n FROM mentions WHERE project_id = ? GROUP BY 1`, p.id)) {
    if (r.label in expected) expected[r.label as keyof typeof expected] = r.n;
  }
  const stats = projectStats(p.id, 30);
  assert.deepEqual(
    { positive: stats.labels.positive, neutral: stats.labels.neutral, negative: stats.labels.negative, pending: stats.labels.pending },
    expected,
  );
  const view = toProjectViews(listProjects()).find((v) => v.id === p.id)!;
  assert.equal(view.stats.total, expected.positive + expected.neutral + expected.negative + expected.pending);
});

test("转载折叠与按来源：用舆情表里的标题指纹和来源，删掉第一条后由下一条顶上", () => {
  const p = createProject(validateProjectInput({ name: "九寨沟", keywords: ["九寨沟"] }));
  ingestItems({
    sourceId: "push",
    projectId: null,
    query: null,
    items: [
      { url: "https://a.com/1", title: "九寨沟景区全域恢复开放_四川在线" },
      { url: "https://b.com/2", title: "九寨沟景区全域恢复开放 - 网易" },
      { url: "https://c.com/3", title: "九寨沟迎来初雪景观" },
    ],
  });
  const rows = all<{ id: number; title_fp: string; source_id: string; item_fp: string }>(
    "SELECT m.id, m.title_fp, m.source_id, i.title_fp AS item_fp FROM mentions m JOIN items i ON i.id = m.item_id ORDER BY m.id",
  );
  assert.ok(rows.every((r) => r.title_fp === r.item_fp && r.title_fp !== "" && r.source_id === "push"));
  const [first, second] = rows;

  let folded = listMentions({}, { projectId: p.id, fold: true });
  assert.equal(folded.total, 2);
  assert.equal(folded.items.length, 2);
  assert.equal(folded.items.find((m) => m.id === first!.id)?.dupCount, 1);
  assert.ok(!folded.items.some((m) => m.id === second!.id));

  // 第一条删除后，同组的下一条出现在列表里；回收站里也按组折叠
  updateMention(first!.id, { deleted: true });
  folded = listMentions({}, { projectId: p.id, fold: true });
  assert.equal(folded.total, 2);
  assert.equal(folded.items.find((m) => m.id === second!.id)?.dupCount, 0);
  const trash = listMentions({ state: "deleted" }, { projectId: p.id, fold: true });
  assert.deepEqual(trash.items.map((m) => m.id), [first!.id]);

  // 按来源筛选、信息源页的近 7 天命中数都走舆情表里的来源
  assert.equal(listMentions({ sourceId: "push" }, { projectId: p.id }).total, 2);
  assert.equal(listMentions({ sourceId: "so360" }, { projectId: p.id }).total, 0);
  assert.equal(sourceUsage().get("push")?.mentions7d, 2);
});

test("正文存在 item_bodies：入库带正文、再次采集补正文、抓取详情页后都能读到", () => {
  const long = "九寨沟景区观景台附近发生游客肢体冲突，警方已依法传唤涉事人员。".repeat(4);
  ingestItems({
    sourceId: "push",
    projectId: null,
    query: null,
    items: [
      { url: "https://x.com/with", title: "九寨沟游客冲突", content: long },
      { url: "https://x.com/later", title: "九寨沟初雪" },
    ],
  });
  const id = (url: string) => get<{ id: number }>("SELECT id FROM items WHERE url = ?", url)!.id;
  assert.equal(getItemDetail(id("https://x.com/with"))!.content, long);
  assert.equal(getItemDetail(id("https://x.com/later"))!.content, "");

  // 同一链接再次采集到时带了正文：补上，状态改为已有正文
  ingestItems({ sourceId: "push", projectId: null, query: null, items: [{ url: "https://x.com/later", title: "九寨沟初雪", content: long }] });
  assert.equal(getItemDetail(id("https://x.com/later"))!.content, long);
  assert.equal(get<{ s: string }>("SELECT content_status AS s FROM items WHERE id = ?", id("https://x.com/later"))!.s, "ok");

  // 抓取详情页得到的正文覆盖原来的
  saveArticle(id("https://x.com/with"), { content: "新的正文".repeat(30), publishedAt: null, siteName: "央广网", via: "direct" });
  assert.equal(getItemDetail(id("https://x.com/with"))!.content, "新的正文".repeat(30));
  assert.equal(get<{ n: number }>("SELECT COUNT(*) AS n FROM item_bodies")!.n, 2);

  // 删除内容时正文一起删掉；内容库的「没命中」筛选不受影响
  run("DELETE FROM items WHERE url = ?", "https://x.com/with");
  assert.equal(get<{ n: number }>("SELECT COUNT(*) AS n FROM item_bodies")!.n, 1);
  assert.equal(listItems({ matched: "none" }).total, 1);
});
