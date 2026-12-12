import { freshDb } from "./setup.ts";
import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { all, get, run } from "../src/server/db.ts";
import { createProject, getProject, toProjectViews, updateProject, validateProjectInput } from "../src/server/collect/projects.ts";
import { ingestItems, runProject } from "../src/server/collect/runner.ts";
import { setSearchRunnerForTest } from "../src/server/collect/search/index.ts";
import { batchItems, batchMentions } from "../src/server/manage.ts";
import { createApp } from "../src/server/app.ts";
import { config } from "../src/server/config.ts";
import { getItemDetail, listItems, listMentions, listRuns, projectStats } from "../src/server/queries.ts";
import type { RawItem } from "../src/server/collect/types.ts";

beforeEach(() => {
  freshDb();
  setSearchRunnerForTest(null);
});

const project = (raw: Record<string, unknown>) => createProject(validateProjectInput(raw));
const ITEMS: RawItem[] = [
  { url: "https://n.example.com/1", title: "九寨沟游客投诉排队太久" },
  { url: "https://n.example.com/2", title: "九寨沟冬季门票优惠" },
  { url: "https://n.example.com/3", title: "成都美食攻略" },
];

test("采集批次：本轮新增的内容和命中都记下 run_id，可以按批次筛选", async () => {
  const p = project({ name: "九寨沟", keywords: ["九寨沟"] });
  setSearchRunnerForTest(async (source) => (source.id === "so360" ? ITEMS : []));
  const r = await runProject(p.id, "manual");
  assert.ok(r);
  const list = listMentions({ runId: r.runId }, { projectId: p.id });
  assert.equal(list.total, 3, "本轮搜到的 3 条都按信任模式收录");
  assert.equal(listItems({ runId: r.runId }).total, 3);
  assert.equal(listMentions({ runId: r.runId + 1 }, {}).total, 0);

  // 采集记录据此决定显示「查看结果」「新增内容」；升级前没记批次的旧记录两个都是 false
  const view = listRuns({}).items.find((x) => x.id === r.runId);
  assert.equal(view?.hasResults, true);
  assert.equal(view?.hasItems, true);
  run("UPDATE mentions SET run_id = NULL");
  run("UPDATE items SET run_id = NULL");
  const legacy = listRuns({}).items.find((x) => x.id === r.runId);
  assert.equal(legacy?.hasResults, false, "旧记录不给出会打开空列表的链接");
  assert.equal(legacy?.hasItems, false);
});

test("批量操作：已读、改分、不相关、重新研判", () => {
  const p = project({ name: "九寨沟", keywords: ["九寨沟"] });
  ingestItems({ sourceId: "push", projectId: null, query: null, items: ITEMS });
  const ids = listMentions({}, { projectId: p.id }).items.map((m) => m.id);
  assert.equal(ids.length, 2);
  assert.equal(batchMentions(ids, "read"), 2);
  assert.equal(listMentions({ state: "new" }, { projectId: p.id }).total, 0);
  assert.equal(batchMentions([ids[0]], "score", 1), 1);
  assert.equal(listMentions({ label: "negative" }, { projectId: p.id }).total, 1);
  assert.equal(batchMentions([ids[1]], "irrelevant"), 1);
  assert.equal(listMentions({ relevance: "irrelevant" }, { projectId: p.id }).total, 1);
  assert.equal(batchMentions(ids, "restoreAi"), 2);
  assert.equal(listMentions({ label: "pending" }, { projectId: p.id }).total, 2);
  assert.throws(() => batchMentions(ids, "score", 9), /1–5/);
  assert.throws(() => batchMentions(ids, "drop"), /不支持/);
});

test("删除是软删除：不出现在列表和统计里，再次采集也不会回来，可以从回收站恢复", async () => {
  const p = project({ name: "九寨沟", keywords: ["九寨沟"] });
  ingestItems({ sourceId: "push", projectId: null, query: null, items: ITEMS });
  const target = listMentions({}, { projectId: p.id }).items.find((m) => m.item.title.includes("投诉"))!;
  assert.equal(batchMentions([target.id], "delete"), 1);
  assert.equal(listMentions({}, { projectId: p.id }).total, 1);
  assert.equal(listMentions({ state: "deleted" }, { projectId: p.id }).total, 1);
  assert.equal(projectStats(p.id, 30).total, 1);
  assert.equal(toProjectViews([getProject(p.id)!])[0]!.stats.total, 1);
  // 同一篇再次被采集到：命中记录仍在回收站，不会重新出现
  ingestItems({ sourceId: "push", projectId: p.id, query: "九寨沟", items: [ITEMS[0]!] });
  assert.equal(listMentions({}, { projectId: p.id }).total, 1);
  // 增量同步能拿到删除（带 deletedAt），方便外部平台同步删掉
  const synced = listMentions({ relevance: "all" }, { projectId: p.id, updatedSince: "1970-01-01T00:00:00.000Z" });
  assert.ok(synced.items.some((m) => m.id === target.id && m.deletedAt));
  assert.equal(batchMentions([target.id], "restore"), 1);
  assert.equal(listMentions({}, { projectId: p.id }).total, 2);
});

test("内容库：按命中情况筛选，删除连带删命中，规则变化后可以重新匹配", () => {
  const p = project({ name: "九寨沟", keywords: ["九寨沟"] });
  ingestItems({ sourceId: "push", projectId: null, query: null, items: ITEMS });
  assert.equal(listItems({}).total, 3);
  assert.equal(listItems({ matched: "none" }).items[0]!.title, "成都美食攻略");
  const matched = listItems({ matched: "yes" });
  assert.equal(matched.total, 2);
  assert.deepEqual(matched.items[0]!.projects.map((x) => x.name), ["九寨沟"]);
  assert.equal(listItems({ projectId: p.id }).total, 2);
  // 改规则后对「未命中」的内容重新匹配
  updateProject(p.id, validateProjectInput({ keywords: ["九寨沟", "成都"] }, getProject(p.id)!));
  const orphan = listItems({ matched: "none" }).items[0]!;
  assert.equal(batchItems([orphan.id], "rematch"), 1);
  assert.equal(getItemDetail(orphan.id)!.mentions.length, 1);
  // 删除内容：项目里的命中一起删除
  assert.equal(batchItems([orphan.id], "delete"), 1);
  assert.equal(get<{ n: number }>("SELECT COUNT(*) AS n FROM mentions WHERE item_id = ?", orphan.id)?.n, 0);
  assert.equal(listItems({}).total, 2);
  // 补抓正文：只对没有正文或抓取失败的内容重新排队（命中时已经在排队的不重复处理）
  const ids = listItems({}).items.map((i) => i.id);
  assert.equal(batchItems(ids, "fetchContent"), 0, "入库时已在排队");
  run("UPDATE items SET content_status = 'failed', content_attempts = 2");
  assert.equal(batchItems(ids, "fetchContent"), 2);
  assert.equal(all("SELECT id FROM items WHERE content_status = 'pending'").length, 2);
  assert.throws(() => batchItems(Array.from({ length: 501 }, (_, i) => i + 1), "delete"), /最多/);
});

test("删除采集记录：单条、批量；只删记录，这一轮的内容和舆情照常保留；进行中的不能删", async () => {
  config.adminPassword = "";
  const app = createApp({ serveWeb: false });
  const post = (path: string, body: unknown) => app.request(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const del = (path: string) => app.request(path, { method: "DELETE" });
  const p = project({ name: "九寨沟", keywords: ["九寨沟"] });
  setSearchRunnerForTest(async (source) => (source.id === "so360" ? ITEMS : []));
  const a = (await runProject(p.id, "manual"))!.runId;
  const b = (await runProject(p.id, "manual"))!.runId;
  const c = (await runProject(p.id, "manual"))!.runId;
  run("UPDATE runs SET status = 'running', finished_at = NULL WHERE id = ?", c);
  const before = { mentions: listMentions({}, { projectId: p.id }).total, ofA: listMentions({ runId: a }, { projectId: p.id }).total, items: listItems({}).total };
  assert.equal(before.ofA, 3);

  let r = await del(`/api/runs/${a}`);
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { deleted: 1, running: 0 });
  assert.equal((await del(`/api/runs/${a}`)).status, 404, "已经删了");
  r = await del(`/api/runs/${c}`);
  assert.equal(r.status, 409, "进行中的不能删");
  assert.match(((await r.json()) as { error: string }).error, /还在进行/);

  r = await post("/api/runs/batch-delete", { ids: [b, c, 99_999, b] });
  assert.deepEqual(await r.json(), { deleted: 1, running: 1 });
  assert.deepEqual(listRuns({}).items.map((x) => x.id), [c]);
  assert.deepEqual(
    { mentions: listMentions({}, { projectId: p.id }).total, ofA: listMentions({ runId: a }, { projectId: p.id }).total, items: listItems({}).total },
    before,
    "采集到的内容和舆情不受影响",
  );
  assert.equal((await post("/api/runs/batch-delete", { ids: "x" })).status, 400);
  assert.deepEqual(await (await post("/api/runs/batch-delete", { ids: [] })).json(), { deleted: 0, running: 0 });
});
