import { freshDb } from "./setup.ts";
import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { get } from "../src/server/db.ts";
import { config } from "../src/server/config.ts";
import { createApp } from "../src/server/app.ts";
import { createProject, validateProjectInput } from "../src/server/collect/projects.ts";
import { collectorTasks, ingestItems } from "../src/server/collect/runner.ts";
import { getSource, updateSource, validateSourceInput } from "../src/server/collect/sources.ts";
import { cleanComments } from "../src/server/collect/store.ts";
import { buildSystemPrompt, buildUserPayload } from "../src/server/ai/sentiment.ts";
import { getMentionDetail } from "../src/server/queries.ts";
import { createApiKey } from "../src/server/auth.ts";

const app = createApp({ serveWeb: false });

beforeEach(() => {
  freshDb();
  config.adminPassword = "";
});

const COMMENTS = [
  { text: "风景是真的美", likes: 120, author: "游客B" },
  { text: "排队排了三个小时，观光车太少", likes: 23000, author: "游客A", ip: "四川" },
  { text: "  ", likes: 9 },
  "不是对象",
];

test("热门评论：整理（去空、按点赞排序、限长）后随内容入库，详情里能看到；再次采集带了新评论就更新", () => {
  assert.deepEqual(cleanComments(COMMENTS).map((c) => [c.text, c.likes]), [
    ["排队排了三个小时，观光车太少", 23000],
    ["风景是真的美", 120],
  ]);
  assert.equal(cleanComments(Array.from({ length: 30 }, (_, i) => ({ text: `评论${i}`, likes: i }))).length, 20);
  assert.deepEqual(cleanComments("x"), []);

  const p = createProject(validateProjectInput({ name: "九寨沟", keywords: ["九寨沟"] }));
  ingestItems({ sourceId: "douyin", projectId: p.id, query: "九寨沟", items: [{ url: "https://www.douyin.com/video/1", title: "刚从九寨沟回来，听我一句劝", comments: cleanComments(COMMENTS) }] });
  const id = get<{ id: number }>("SELECT id FROM mentions WHERE project_id = ?", p.id)!.id;
  const d = getMentionDetail(id)!;
  assert.deepEqual(d.comments.map((c) => [c.text, c.likes, c.author, c.ip]), [
    ["排队排了三个小时，观光车太少", 23000, "游客A", "四川"],
    ["风景是真的美", 120, "游客B", null],
  ]);
  // 再次采集到同一条、没带评论：保留原来的；带了：换成新的
  ingestItems({ sourceId: "douyin", projectId: p.id, query: "九寨沟", items: [{ url: "https://www.douyin.com/video/1", title: "刚从九寨沟回来，听我一句劝" }] });
  assert.equal(getMentionDetail(id)!.comments.length, 2);
  ingestItems({ sourceId: "douyin", projectId: p.id, query: "九寨沟", items: [{ url: "https://www.douyin.com/video/1", title: "刚从九寨沟回来，听我一句劝", comments: [{ text: "门票太贵", likes: 50, author: null, ip: null }] }] });
  assert.deepEqual(getMentionDetail(id)!.comments.map((c) => c.text), ["门票太贵"]);
});

test("AI 研判的输入：有热门评论时单独给出（带点赞数，限长），提示词里说明怎么用", () => {
  const row = {
    id: 1,
    project_id: 1,
    ai_attempts: 0,
    title: "刚从九寨沟回来，听我一句劝",
    summary: "",
    content: "",
    author: "某博主",
    site_name: "抖音",
    platform: "douyin",
    published_at: "2026-12-05T02:00:00.000Z",
    comments: JSON.stringify(cleanComments([...COMMENTS, { text: "长".repeat(400), likes: 1 }])),
  };
  const [item] = JSON.parse(buildUserPayload([row], [])) as { comments?: string[] }[];
  assert.deepEqual(item!.comments!.slice(0, 2), ["排队排了三个小时，观光车太少（赞 2.3万）", "风景是真的美（赞 120）"]);
  assert.ok(item!.comments!.join("").length <= 600);
  const [plain] = JSON.parse(buildUserPayload([{ ...row, comments: "[]" }], [])) as Record<string, unknown>[];
  assert.equal("comments" in plain!, false);
  assert.match(buildSystemPrompt({ name: "九寨沟", description: "", keywords: ["九寨沟"] }, []), /热门评论/);
});

test("抖音、小红书的搜索方式：保存在源里，随采集任务下发", () => {
  createProject(validateProjectInput({ name: "九寨沟", keywords: ["九寨沟"] }));
  assert.deepEqual(collectorTasks().map((t) => [t.site, t.options]), [
    ["douyin", { sort: "latest", within: 7, comments: 0 }],
    ["xhs", { sort: "latest", within: 7, comments: 0 }],
    ["heimao", { sort: "latest", within: 180, comments: 0 }],
  ]);
  const prev = getSource("douyin")!;
  updateSource("douyin", validateSourceInput({ config: { site: "douyin", sort: "general", within: 1, comments: 50 } }, prev));
  assert.deepEqual(getSource("douyin")!.config, { site: "douyin", sort: "general", within: 1, comments: 20 });
  assert.deepEqual(collectorTasks().find((t) => t.site === "douyin")!.options, { sort: "general", within: 1, comments: 20 });
  // 接口推送、手动补录这类 local 源没有这些选项
  assert.deepEqual(getSource("push")!.config, { site: "push" });
});

test("采集器接口：哪些链接还没入库", async () => {
  const { key } = createApiKey({ name: "采集器", scopes: ["ingest"], projectIds: null });
  ingestItems({ sourceId: "douyin", projectId: null, query: null, items: [{ url: "https://www.douyin.com/video/1", title: "已入库的" }] });
  const res = await app.request("/open/v1/collector/unseen", {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
    body: JSON.stringify({ urls: ["https://www.douyin.com/video/1", "https://www.douyin.com/video/2#x", "ftp://bad", 3] }),
  });
  assert.equal(res.status, 200);
  assert.deepEqual(((await res.json()) as { data: { unseen: string[] } }).data.unseen, ["https://www.douyin.com/video/2#x"]);
  assert.equal((await app.request("/open/v1/collector/unseen", { method: "POST", body: "{}" })).status, 401);
});
