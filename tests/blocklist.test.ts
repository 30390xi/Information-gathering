import { freshDb } from "./setup.ts";
import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { all, get } from "../src/server/db.ts";
import { config } from "../src/server/config.ts";
import { createApp } from "../src/server/app.ts";
import { blockedBy, cleanBlocklist, compileBlocklist, findBlockedMentions, normalizeDomainEntry, purgeBlockedMentions, setGlobalBlocklist } from "../src/server/collect/blocklist.ts";
import { createProject, getProject, updateProject, validateProjectInput } from "../src/server/collect/projects.ts";
import { ingestItems, previewRule, rematchProject } from "../src/server/collect/runner.ts";
import type { BlockedMatches, Blocklist } from "../src/shared/types.ts";

const app = createApp({ serveWeb: false });

beforeEach(() => {
  freshDb();
  config.adminPassword = "";
});

const blocks = (list: Partial<Blocklist>, item: { author?: string | null; siteName?: string | null; url?: string }) =>
  blockedBy(compileBlocklist({ authors: list.authors ?? [], domains: list.domains ?? [] }), { url: "https://example.org/x", ...item });

test("作者黑名单：作者和来源名称都比较，繁简、全半角、大小写、开头的 @ 都不影响；* 代表任意几个字", () => {
  const list = { authors: ["XX旅行社", "*旅游攻略", "广告*号"] };
  assert.equal(blocks(list, { author: "xx旅行社" }), "XX旅行社");
  assert.equal(blocks(list, { author: "@ＸＸ旅行社" }), "XX旅行社");
  assert.equal(blocks(list, { siteName: "XX旅行社" }), "XX旅行社");
  assert.equal(blocks(list, { author: "成都周末旅遊攻略" }), "*旅游攻略");
  assert.equal(blocks(list, { author: "广告小助手号" }), "广告*号");
  // 整个名字一样才算：不是包含
  assert.equal(blocks(list, { author: "XX旅行社官方" }), null);
  assert.equal(blocks(list, { author: "旅游攻略分享" }), null);
  assert.equal(blocks(list, { author: null, siteName: null }), null);
  assert.throws(() => cleanBlocklist({ authors: ["*"] }), /不能只写/);
});

test("域名黑名单：拦网站和全部子域名，可以带路径；粘贴完整网址自动整理", () => {
  const list = { domains: ["spam.com", "weibo.com/123"] };
  assert.equal(blocks(list, { url: "https://spam.com/a" }), "spam.com");
  assert.equal(blocks(list, { url: "http://www.spam.com" }), "spam.com");
  assert.equal(blocks(list, { url: "https://m.news.spam.com/x?y=1" }), "spam.com");
  assert.equal(blocks(list, { url: "https://notspam.com/a" }), null);
  assert.equal(blocks(list, { url: "https://spam.com.cn/a" }), null);
  assert.equal(blocks(list, { url: "https://weibo.com/123/Nabc" }), "weibo.com/123");
  assert.equal(blocks(list, { url: "https://weibo.com/123" }), "weibo.com/123");
  assert.equal(blocks(list, { url: "https://weibo.com/1234/Nabc" }), null);
  assert.equal(blocks(list, { url: "https://weibo.com/456/Nabc" }), null);

  assert.equal(normalizeDomainEntry("https://www.Example.com/abc/?x=1"), "example.com/abc");
  assert.equal(normalizeDomainEntry("*.example.com"), "example.com");
  assert.equal(normalizeDomainEntry("abc"), null);
  assert.deepEqual(cleanBlocklist({ domains: ["https://www.spam.com/", "spam.com", "SPAM.com/a/"] }).domains, ["spam.com", "spam.com/a"]);
  assert.throws(() => cleanBlocklist({ domains: ["不是网址"] }), /不是有效的域名/);
});

test("全局黑名单：命中的内容直接丢弃，不入库也不匹配", () => {
  const p = createProject(validateProjectInput({ name: "九寨沟", keywords: ["九寨沟"] }));
  setGlobalBlocklist({ authors: ["九寨旅行社"], domains: ["spam.com"] });
  const r = ingestItems({
    sourceId: "push",
    projectId: null,
    query: null,
    items: [
      { url: "https://news.example.com/1", title: "九寨沟迎来初雪", author: "记者小李" },
      { url: "https://xhs.example.com/2", title: "九寨沟一日游报名", author: "九寨旅行社" },
      { url: "https://m.spam.com/3", title: "九寨沟门票特价" },
    ],
  });
  assert.deepEqual({ inserted: r.inserted, matched: r.matched, blocked: r.blocked }, { inserted: 1, matched: 1, blocked: 2 });
  assert.equal(get<{ n: number }>("SELECT COUNT(*) AS n FROM items")!.n, 1);
  assert.equal(get<{ n: number }>("SELECT COUNT(*) AS n FROM mentions WHERE project_id = ?", p.id)!.n, 1);
  const run = get<{ detail: string }>("SELECT detail FROM runs WHERE id = ?", r.runId)!;
  assert.equal(JSON.parse(run.detail)[0].blocked, 2);
});

test("项目黑名单：内容照常入库，只是不收进这个项目；删掉黑名单后重新匹配能补回来", () => {
  const a = createProject(validateProjectInput({ name: "九寨沟", keywords: ["九寨沟"], blockedDomains: ["https://www.ads.com/"] }));
  const b = createProject(validateProjectInput({ name: "九寨沟周边", keywords: ["九寨沟"] }));
  assert.deepEqual(getProject(a.id)!.blockedDomains, ["ads.com"]);
  const r = ingestItems({ sourceId: "push", projectId: null, query: null, items: [{ url: "https://ads.com/1", title: "九寨沟酒店团购" }] });
  assert.deepEqual({ inserted: r.inserted, matched: r.matched, blocked: r.blocked }, { inserted: 1, matched: 1, blocked: 1 });
  const projects = all<{ project_id: number }>("SELECT project_id FROM mentions").map((m) => m.project_id);
  assert.deepEqual(projects, [b.id]);

  // 规则预览也按黑名单算：能命中但被拦下的单独计数
  assert.deepEqual(
    (({ matched, blocked }) => ({ matched, blocked }))(previewRule({ keywords: ["九寨沟"], mustWords: [], excludeWords: [], blockedDomains: ["ads.com"] })),
    { matched: 0, blocked: 1 },
  );

  const prev = getProject(a.id)!;
  updateProject(a.id, validateProjectInput({ ...prev, blockedDomains: [] }, prev));
  assert.equal(rematchProject(a.id, 30), 1);
  assert.equal(get<{ n: number }>("SELECT COUNT(*) AS n FROM mentions WHERE project_id = ?", a.id)!.n, 1);
});

test("已收录的：按黑名单找出来，移到回收站（可以只看某个项目）", () => {
  const a = createProject(validateProjectInput({ name: "九寨沟", keywords: ["九寨沟"] }));
  const b = createProject(validateProjectInput({ name: "黄龙", keywords: ["黄龙"] }));
  ingestItems({
    sourceId: "push",
    projectId: null,
    query: null,
    items: [
      { url: "https://ads.com/1", title: "九寨沟黄龙三日游特价", author: "某某旅行社" },
      { url: "https://ads.com/2", title: "九寨沟酒店团购" },
      { url: "https://news.example.com/3", title: "九寨沟恢复开放", author: "某某旅行社" },
      { url: "https://news.example.com/4", title: "黄龙景区限流" },
    ],
  });
  const list = { authors: [], domains: ["ads.com"] };
  const all3 = findBlockedMentions(list, null);
  assert.equal(all3.count, 3); // ads.com/1 在两个项目里各一条，ads.com/2 一条
  assert.ok(all3.samples.every((s) => s.by === "ads.com" && s.url.startsWith("https://ads.com/")));
  assert.equal(findBlockedMentions(list, b.id).count, 1);
  assert.equal(findBlockedMentions({ authors: ["某某旅行社"], domains: [] }, a.id).count, 2);

  assert.equal(purgeBlockedMentions(list, a.id), 2);
  assert.equal(get<{ n: number }>("SELECT COUNT(*) AS n FROM mentions WHERE deleted_at IS NOT NULL")!.n, 2);
  assert.equal(findBlockedMentions(list, null).count, 1);
  assert.equal(findBlockedMentions({ authors: [], domains: [] }, null).count, 0);
});

test("接口：全局黑名单读写与校验、从详情一键屏蔽（全局 / 本项目，可同时清理已收录的）", async () => {
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await app.request(path, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, json: (await res.json()) as Record<string, unknown> };
  };
  const p = createProject(validateProjectInput({ name: "九寨沟", keywords: ["九寨沟"] }));
  ingestItems({
    sourceId: "push",
    projectId: null,
    query: null,
    items: [
      { url: "https://ads.com/1", title: "九寨沟一日游", author: "某某旅行社" },
      { url: "https://news.example.com/2", title: "九寨沟初雪", author: "记者" },
    ],
  });

  const bad = await call("PUT", "/api/settings/blocklist", { authors: [], domains: ["不是网址"] });
  assert.equal(bad.status, 400);
  const ok = await call("PUT", "/api/settings/blocklist", { authors: ["@营销号"], domains: ["https://www.spam.com/a/"] });
  assert.deepEqual(ok.json, { authors: ["@营销号"], domains: ["spam.com/a"] });
  assert.deepEqual((await call("GET", "/api/settings")).json.blocklist, { authors: ["@营销号"], domains: ["spam.com/a"] });

  const m = await call("POST", "/api/blocklist/matches", { authors: ["某某旅行社"], domains: [] });
  assert.equal((m.json as unknown as BlockedMatches).count, 1);

  // 只在本项目屏蔽这个作者，并把已收录的移到回收站
  const added = await call("POST", "/api/blocklist/add", { scope: "project", projectId: p.id, author: "某某旅行社", purge: true });
  assert.deepEqual(added.json, { ok: true, purged: 1 });
  assert.deepEqual(getProject(p.id)!.blockedAuthors, ["某某旅行社"]);
  // 全局屏蔽网站，不清理
  const added2 = await call("POST", "/api/blocklist/add", { scope: "global", domain: "https://news.example.com/2" });
  assert.deepEqual(added2.json, { ok: true, purged: 0 });
  assert.deepEqual((await call("GET", "/api/settings")).json.blocklist, { authors: ["@营销号"], domains: ["spam.com/a", "news.example.com/2"] });
  assert.equal((await call("POST", "/api/blocklist/add", { scope: "global" })).status, 400);
});
