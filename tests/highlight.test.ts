import { freshDb } from "./setup.ts";
import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { get, run } from "../src/server/db.ts";
import { compileTerm, findHits, type CompiledTerm, type HitKind } from "../src/server/lib/text.ts";
import { createProject, validateProjectInput } from "../src/server/collect/projects.ts";
import { ingestItems } from "../src/server/collect/runner.ts";
import { getMentionDetail } from "../src/server/queries.ts";
import type { TextHit } from "../src/shared/types.ts";

beforeEach(() => {
  freshDb();
});

const terms = (list: [string, HitKind][]) => list.map(([raw, kind]) => ({ term: compileTerm(raw) as CompiledTerm, kind }));
/** 命中处对应的原文 */
const words = (text: string, hits: TextHit[]) => hits.map((h) => text.slice(h.start, h.end));

test("命中位置：繁简、全半角、大小写都对得上原文，英文按整词", () => {
  const text = "九寨溝景區門票上漲；ＪＩＵＺＨＡＩ valley 很美，jiuzhaigou 不算整词";
  const hits = findHits(text, terms([["九寨沟", "keyword"], ["jiuzhai", "keyword"], ["景区", "must"]]));
  assert.deepEqual(words(text, hits), ["九寨溝", "景區", "ＪＩＵＺＨＡＩ"]);
  assert.deepEqual(hits.map((h) => [h.kind, h.term]), [["keyword", "九寨沟"], ["must", "景区"], ["keyword", "jiuzhai"]]);
  // 位置按原文排序、互不重叠
  for (let i = 1; i < hits.length; i += 1) assert.ok(hits[i]!.start >= hits[i - 1]!.end);
});

test("命中位置：重叠时主体词优先、长的优先；多个空格、表情等不影响位置；可以限制条数", () => {
  const text = "黄龙景区  黄龙溪 👍 黄龙景区";
  const hits = findHits(text, terms([["龙景", "must"], ["黄龙", "keyword"], ["黄龙景区", "keyword"]]));
  assert.deepEqual(words(text, hits), ["黄龙景区", "黄龙", "黄龙景区"]);
  assert.equal(findHits(text, terms([["黄龙", "keyword"]]), 2).length, 2);
  assert.deepEqual(findHits("", terms([["黄龙", "keyword"]])), []);
  assert.deepEqual(findHits(text, []), []);
});

test("舆情详情返回标题、摘要、正文里主体词和限定词的命中位置", () => {
  const p = createProject(validateProjectInput({ name: "九寨沟", keywords: ["九寨沟", "九寨+门票"], mustWords: ["景区"] }));
  // 入库时正文要有 80 字以上才会保存
  const content = [
    "国庆假期首日，九寨沟景区迎来客流高峰，入园人数在上午十点前就达到了当日预约上限。",
    "",
    "其他内容与本项目无关：周边城市的交通管制措施将持续到假期结束，请市民合理安排出行。",
    "游客反映九寨门票预约系统拥堵，景區回应正在扩容，并提醒游客错峰出行、提前规划行程。",
  ].join("\n");
  ingestItems({
    sourceId: "push",
    projectId: null,
    query: null,
    items: [{ url: "https://x.com/1", title: "九寨溝景區國慶迎客流高峰", summary: "九寨沟游客排队", content }],
  });
  const id = get<{ id: number }>("SELECT id FROM mentions WHERE project_id = ?", p.id)!.id;
  const d = getMentionDetail(id)!;
  assert.deepEqual(words(d.item.title, d.highlights.title), ["九寨溝", "景區"]);
  assert.deepEqual(words(d.item.summary, d.highlights.summary), ["九寨沟"]);
  assert.deepEqual(words(d.content, d.highlights.content), ["九寨沟", "景区", "九寨", "门票", "景區"]);
  assert.deepEqual(d.highlights.content.map((h) => h.kind), ["keyword", "must", "keyword", "keyword", "must"]);

  // 关键词改了以后，入库时命中的词照样高亮（能看出当初为什么收录）
  run("UPDATE projects SET keywords = ? WHERE id = ?", JSON.stringify(["九寨"]), p.id);
  const d2 = getMentionDetail(id)!;
  assert.ok(d2.highlights.title.some((h) => h.term === "九寨沟"));
});

test("按搜索词收录（信任模式）的，搜索词按空格拆开高亮", () => {
  const p = createProject(validateProjectInput({ name: "黄龙", keywords: ["黄龙"], searchQueries: ["黄龙 五彩池"] }));
  ingestItems({ sourceId: "so360", projectId: p.id, query: "黄龙 五彩池", items: [{ url: "https://x.com/2", title: "五彩池的水真清", summary: "松潘一日游" }] });
  const m = get<{ id: number; terms: string }>("SELECT id, terms FROM mentions WHERE project_id = ?", p.id)!;
  assert.deepEqual(JSON.parse(m.terms), ["黄龙 五彩池"]);
  const d = getMentionDetail(m.id)!;
  assert.deepEqual(words(d.item.title, d.highlights.title), ["五彩池"]);
});
