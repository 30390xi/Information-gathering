import { freshDb } from "./setup.ts";
import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { all, get, run } from "../src/server/db.ts";
import { config } from "../src/server/config.ts";
import { createApp } from "../src/server/app.ts";
import { createProject, validateProjectInput } from "../src/server/collect/projects.ts";
import { ingestItems, collectorTasks } from "../src/server/collect/runner.ts";
import { cleanFetchedTitle, createManualMention, guessPlatform, previewManual } from "../src/server/collect/manual.ts";
import { setPagePreviewForTest } from "../src/server/collect/content.ts";
import { setGlobalBlocklist } from "../src/server/collect/blocklist.ts";
import { getMentionDetail } from "../src/server/queries.ts";
import type { MentionView } from "../src/shared/types.ts";

const app = createApp({ serveWeb: false });

beforeEach(() => {
  freshDb();
  config.adminPassword = "";
  setPagePreviewForTest(null);
});

afterEach(() => setPagePreviewForTest(null));

const ARTICLE = "国庆假期首日，九寨沟景区游客排队超过三小时，观光车调度不足，多名游客在公众号留言投诉，景区回应正在增派车辆并加强现场引导。";

test("按链接猜平台：公众号、微博、抖音、小红书、B 站、论坛，其它按新闻", () => {
  assert.equal(guessPlatform("https://mp.weixin.qq.com/s/abc"), "wechat");
  assert.equal(guessPlatform("https://m.weibo.cn/status/1"), "weibo");
  assert.equal(guessPlatform("https://v.douyin.com/abc/"), "douyin");
  assert.equal(guessPlatform("http://xhslink.com/a/b"), "xhs");
  assert.equal(guessPlatform("https://www.bilibili.com/video/BV1"), "video");
  assert.equal(guessPlatform("https://tieba.baidu.com/p/1"), "forum");
  assert.equal(guessPlatform("https://www.scol.com.cn/a"), "news");
});

test("抓到的标题去掉末尾像网站名的后缀，正常的副标题不动", () => {
  assert.equal(cleanFetchedTitle("四川九寨沟县大寨村：满坡葡萄兴古寨 _光明网", null), "四川九寨沟县大寨村：满坡葡萄兴古寨");
  assert.equal(cleanFetchedTitle("九寨沟恢复开放_四川频道_人民网", null), "九寨沟恢复开放");
  assert.equal(cleanFetchedTitle("九寨沟景区全域恢复开放 - 网易", null), "九寨沟景区全域恢复开放");
  assert.equal(cleanFetchedTitle("九寨沟冬游攻略 | 九寨沟发布", "九寨沟发布"), "九寨沟冬游攻略");
  assert.equal(cleanFetchedTitle("九寨沟 - 冬季开放公告", null), "九寨沟 - 冬季开放公告");
  assert.equal(cleanFetchedTitle("九寨沟", null), "九寨沟");
});

test("粘贴链接预览：抓标题和正文，并列出已经收录在哪些项目", async () => {
  const p = createProject(validateProjectInput({ name: "九寨沟", keywords: ["九寨沟"] }));
  ingestItems({ sourceId: "push", projectId: null, query: null, items: [{ url: "https://mp.weixin.qq.com/s/old", title: "九寨沟冬季开放公告" }] });
  setPagePreviewForTest(async (url) => ({ title: `标题：${url.slice(-3)}`, content: ARTICLE, siteName: "九寨沟发布", author: null, publishedAt: "2026-12-01T02:00:00.000Z", via: "direct", error: null }));
  const fresh = await previewManual("https://mp.weixin.qq.com/s/new#rd");
  assert.equal(fresh.url, "https://mp.weixin.qq.com/s/new");
  assert.equal(fresh.platform, "wechat");
  assert.equal(fresh.content, ARTICLE);
  assert.deepEqual(fresh.existing, []);
  const old = await previewManual("https://mp.weixin.qq.com/s/old");
  assert.deepEqual(old.existing.map((e) => [e.projectId, e.projectName, e.deleted]), [[p.id, "九寨沟", false]]);
  await assert.rejects(() => previewManual("ftp://x.com/a"), /http/);
  await assert.rejects(() => previewManual(""), /请粘贴链接/);
});

test("补录：新链接入库到「手动补录」源、收进指定项目并排队研判；不看排除词和黑名单", () => {
  const p = createProject(validateProjectInput({ name: "九寨沟", keywords: ["九寨沟"], excludeWords: ["投诉"] }));
  setGlobalBlocklist({ authors: ["某营销号"], domains: ["mp.weixin.qq.com"] });
  const r = createManualMention({ projectId: p.id, url: "https://mp.weixin.qq.com/s/abc", title: "九寨沟排队三小时", content: ARTICLE, author: "某营销号", publishedAt: "2026-12-01T10:00:00+08:00" });
  assert.deepEqual({ created: r.created, restored: r.restored }, { created: true, restored: false });
  const m = get<{ via: string; ai_status: string; terms: string; published_at: string }>("SELECT via, ai_status, terms, published_at FROM mentions WHERE id = ?", r.mentionId)!;
  assert.deepEqual({ via: m.via, ai: m.ai_status, terms: JSON.parse(m.terms) }, { via: "manual", ai: "pending", terms: [] }); // 排除词命中，规则不算命中，但照样收录
  assert.equal(m.published_at, "2026-12-01T02:00:00.000Z");
  const item = get<{ source_id: string; platform: string; content_status: string; summary: string }>("SELECT source_id, platform, content_status, summary FROM items")!;
  assert.deepEqual({ ...item, summary: item.summary.slice(0, 6) }, { source_id: "manual", platform: "wechat", content_status: "ok", summary: "国庆假期首日" });
  assert.equal(getMentionDetail(r.mentionId)!.content, ARTICLE);
});

test("补录：已经收录的不重复收，回收站里的恢复；同一篇也能补录到别的项目", () => {
  const a = createProject(validateProjectInput({ name: "九寨沟", keywords: ["九寨沟"] }));
  const b = createProject(validateProjectInput({ name: "阿坝文旅", keywords: ["阿坝"] }));
  ingestItems({ sourceId: "push", projectId: null, query: null, items: [{ url: "https://news.example.com/1", title: "九寨沟恢复开放" }] });
  const id = get<{ id: number }>("SELECT id FROM mentions WHERE project_id = ?", a.id)!.id;

  const again = createManualMention({ projectId: a.id, url: "https://news.example.com/1", title: "随便写的标题" });
  assert.deepEqual(again, { mentionId: id, created: false, restored: false });

  run("UPDATE mentions SET deleted_at = ? WHERE id = ?", new Date().toISOString(), id);
  assert.deepEqual(createManualMention({ projectId: a.id, url: "https://news.example.com/1", title: "九寨沟恢复开放" }), { mentionId: id, created: false, restored: true });
  assert.equal(get<{ d: string | null }>("SELECT deleted_at AS d FROM mentions WHERE id = ?", id)!.d, null);

  const other = createManualMention({ projectId: b.id, url: "https://news.example.com/1", title: "九寨沟恢复开放" });
  assert.equal(other.created, true);
  // 内容还是原来的那条，来源不变
  assert.equal(get<{ n: number }>("SELECT COUNT(*) AS n FROM items")!.n, 1);
  assert.equal(get<{ s: string }>("SELECT source_id AS s FROM items")!.s, "push");
});

test("补录：没有链接时只贴标题和正文，每次都是新内容；校验必填项和时间", () => {
  const p = createProject(validateProjectInput({ name: "九寨沟", keywords: ["九寨沟"] }));
  const r1 = createManualMention({ projectId: p.id, title: "游客来电反映九寨沟观光车排队", content: ARTICLE });
  const r2 = createManualMention({ projectId: p.id, title: "游客来电反映九寨沟观光车排队", content: ARTICLE });
  assert.ok(r1.created && r2.created && r1.mentionId !== r2.mentionId);
  const items = all<{ url: string; url_key: string; platform: string }>("SELECT url, url_key, platform FROM items ORDER BY id");
  assert.equal(items.length, 2);
  assert.ok(items.every((i) => i.url === "" && i.url_key.startsWith("manual:") && i.platform === "other"));
  assert.deepEqual(JSON.parse(get<{ terms: string }>("SELECT terms FROM mentions WHERE id = ?", r1.mentionId)!.terms), ["九寨沟"]);

  assert.throws(() => createManualMention({ projectId: p.id, title: "" }), /标题/);
  assert.throws(() => createManualMention({ projectId: 999, title: "x" }), /项目/);
  assert.throws(() => createManualMention({ projectId: p.id, title: "x", url: "javascript:alert(1)" }), /http/);
  assert.throws(() => createManualMention({ projectId: p.id, title: "x", publishedAt: "明天" }), /格式/);
  assert.throws(() => createManualMention({ projectId: p.id, title: "x", publishedAt: new Date(Date.now() + 86_400_000).toISOString() }), /晚于现在/);
});

test("接口：补录返回舆情条目；「手动补录」不算本机采集器的源，不下发采集任务", async () => {
  const p = createProject(validateProjectInput({ name: "九寨沟", keywords: ["九寨沟"] }));
  const res = await app.request("/api/mentions/manual", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ projectId: p.id, url: "https://weibo.com/123/abc", title: "九寨沟太美了" }),
  });
  assert.equal(res.status, 200);
  const body = (await res.json()) as { created: boolean; mention: MentionView };
  assert.equal(body.created, true);
  assert.equal(body.mention.via, "manual");
  assert.equal(body.mention.item.platform, "weibo");
  assert.equal(body.mention.item.sourceName, "手动补录");
  const bad = await app.request("/api/mentions/manual", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ projectId: p.id }) });
  assert.equal(bad.status, 400);
  assert.ok(collectorTasks().every((t) => t.site !== "manual" && t.site !== "push"));
});

test("公众号文章不管从哪个源来都归到「公众号」平台", () => {
  ingestItems({ sourceId: "push", projectId: null, query: null, items: [{ url: "https://mp.weixin.qq.com/s/xyz", title: "某公众号文章" }, { url: "https://news.example.com/x", title: "新闻" }] });
  assert.deepEqual(all<{ platform: string }>("SELECT platform FROM items ORDER BY id").map((r) => r.platform), ["wechat", "other"]);
});
