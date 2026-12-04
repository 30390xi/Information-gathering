import { freshDb } from "./setup.ts";
import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { all, get } from "../src/server/db.ts";
import { createProject, getProject, updateProject, validateProjectInput } from "../src/server/collect/projects.ts";
import { ingestItems, previewRule, rematchProject, runProject } from "../src/server/collect/runner.ts";
import { setSearchRunnerForTest } from "../src/server/collect/search/index.ts";
import { setArticleFetcherForTest, drainContentQueue } from "../src/server/collect/content.ts";
import { drainAiQueue, parseVerdicts, setAiCallerForTest, buildSystemPrompt } from "../src/server/ai/sentiment.ts";
import { updateAiSettings } from "../src/server/settings.ts";
import { listMentions, projectStats, updateMention } from "../src/server/queries.ts";
import { cleanup } from "../src/server/collect/scheduler.ts";
import { createSource, validateSourceInput } from "../src/server/collect/sources.ts";
import type { RawItem } from "../src/server/collect/types.ts";

beforeEach(() => {
  freshDb();
  setSearchRunnerForTest(null);
  setArticleFetcherForTest(null);
  setAiCallerForTest(null);
});

function project(raw: Record<string, unknown>) {
  return createProject(validateProjectInput(raw));
}

const NEWS: RawItem[] = [
  { url: "https://news.example.com/a?utm_source=x", title: "九寨沟景区发生游客冲突", summary: "警方已介入", siteName: "某新闻", platform: "news" },
  { url: "https://news.example.com/b", title: "这里的水太蓝了", summary: "随手拍", platform: "news" },
  { url: "https://news.example.com/c", title: "九寨沟、黄龙联票推出", summary: "黄龙景区同步执行", platform: "news" },
];

test("项目采集：搜索结果入库、去重、信任模式与跨项目严格匹配、排除词", async () => {
  const jzg = project({ name: "九寨沟", keywords: ["九寨沟"], excludeWords: ["联票"] });
  const hl = project({ name: "黄龙", keywords: ["黄龙"], mustWords: ["景区"] });
  const calls: string[] = [];
  setSearchRunnerForTest(async (source, query) => {
    calls.push(`${source.id}:${query}`);
    return source.id === "so360" && query === "九寨沟" ? NEWS : [];
  });
  const r = await runProject(jzg.id, "manual");
  assert.ok(r);
  assert.equal(r.status, "ok");
  // 默认公共源里能用的只有 360 与 B 站（DeepSeek 缺密钥、微博缺 Cookie 被跳过，抖音小红书由本机采集）
  assert.deepEqual(calls.sort(), ["bili:九寨沟", "so360:九寨沟"]);
  assert.ok(r.tasks.some((t) => t.sourceId === "deepseek" && t.status === "skipped"));
  const jzgMentions = listMentions({}, { projectId: jzg.id }).items.map((m) => m.item.title).sort();
  // a 严格命中；b 没写主体词但来自本项目搜索（信任模式）；c 命中排除词「联票」
  assert.deepEqual(jzgMentions, ["九寨沟景区发生游客冲突", "这里的水太蓝了"]);
  // 黄龙项目没有搜索，但 c 同时提到了「黄龙」+「景区」，严格匹配收录
  assert.deepEqual(listMentions({}, { projectId: hl.id }).items.map((m) => m.item.title), ["九寨沟、黄龙联票推出"]);
  // 存原始链接（能直接打开），去重键去掉了追踪参数：换了追踪参数的同一篇报道不会重复入库
  const row = get<{ url: string; url_key: string }>("SELECT url, url_key FROM items WHERE title = '九寨沟景区发生游客冲突'");
  assert.equal(row?.url, "https://news.example.com/a?utm_source=x");
  assert.equal(row?.url_key, "news.example.com/a");
  setSearchRunnerForTest(async (source, query) => (source.id === "so360" && query === "九寨沟" ? [{ ...NEWS[0]!, url: "https://news.example.com/a?spm=abc" }] : []));
  await runProject(jzg.id, "manual");
  assert.equal(get<{ n: number }>("SELECT COUNT(*) AS n FROM items")?.n, 3);
  assert.ok(getProject(jzg.id)?.nextRunAt);
});

test("正文抓取后再研判；AI 结论、人工校正、统计口径", async () => {
  const p = project({ name: "九寨沟", keywords: ["九寨沟"], description: "四川阿坝州 5A 景区" });
  setSearchRunnerForTest(async (source) => (source.id === "so360" ? NEWS.slice(0, 2) : []));
  setArticleFetcherForTest(async () => ({ content: "九寨沟景区观景台附近发生游客肢体冲突，警方已依法传唤涉事人员。".repeat(3), publishedAt: new Date(Date.now() - 2 * 86_400_000).toISOString(), siteName: "央广网", via: "direct" }));
  await runProject(p.id, "manual");
  assert.equal(get<{ n: number }>("SELECT COUNT(*) AS n FROM items WHERE content_status = 'pending'")?.n, 2);
  // 正文还在排队时 AI 先不判
  updateAiSettings({ apiKey: "sk-test" });
  const prompts: string[] = [];
  setAiCallerForTest(async ({ system, user }) => {
    prompts.push(system);
    const items = JSON.parse(user) as { index: number; title: string; text: string }[];
    return {
      model: "fake-model",
      content: JSON.stringify({
        results: items.map((it) =>
          it.title.includes("冲突")
            ? { index: it.index, relevant: true, score: 1, category: "安全事故", risk: "high", publisher: "media", summary: "景区发生游客冲突", reason: "治安事件" }
            : { index: it.index, relevant: false, score: 3, category: "其他", risk: "none", publisher: "user", summary: "与景区无关", reason: "无关" },
        ),
      }),
    };
  });
  assert.equal(await drainAiQueue(), 0, "正文抓取中，研判等待");
  await drainContentQueue(() => undefined);
  assert.equal(get<{ n: number }>("SELECT COUNT(*) AS n FROM items WHERE content_status = 'ok'")?.n, 2);
  assert.equal(await drainAiQueue(), 2);
  assert.match(prompts[0]!, /四川阿坝州 5A 景区/);

  const negative = listMentions({ label: "negative" }, { projectId: p.id }).items;
  assert.equal(negative.length, 1);
  assert.equal(negative[0]!.ai.risk, "high");
  assert.equal(negative[0]!.item.siteName, "某新闻", "搜索结果自带的媒体名优先");
  assert.equal(listMentions({ relevance: "irrelevant" }, { projectId: p.id }).items.length, 1);

  let stats = projectStats(p.id, 30);
  assert.deepEqual(stats.labels, { positive: 0, neutral: 0, negative: 1, pending: 0 });
  assert.equal(stats.irrelevant, 1);

  // 人工把差评改成中评：有效标签以人工为准，且作为示例进入下次提示词
  const changed = updateMention(negative[0]!.id, { manualScore: 3 });
  assert.equal(changed?.effective.label, "neutral");
  stats = projectStats(p.id, 30);
  assert.equal(stats.labels.neutral, 1);
  assert.match(buildSystemPrompt(getProject(p.id)!, ["「九寨沟景区发生游客冲突」→ 3 分（中评）"]), /人工校正过的例子/);
});

test("AI 失败按退避重试，额度用完暂停", async () => {
  const p = project({ name: "九寨沟", keywords: ["九寨沟"] });
  ingestItems({ sourceId: "push", projectId: p.id, query: null, items: [{ url: "https://x.com/1", title: "九寨沟初雪", content: "九寨沟迎来今冬初雪，游客纷纷拍照留念。".repeat(5) }] });
  updateAiSettings({ apiKey: "sk-test" });
  setAiCallerForTest(async () => {
    throw new Error("AI 接口HTTP 500");
  });
  await drainAiQueue();
  const row = get<{ ai_status: string; ai_attempts: number; ai_next_at: string | null }>("SELECT ai_status, ai_attempts, ai_next_at FROM mentions");
  assert.equal(row?.ai_status, "pending");
  assert.equal(row?.ai_attempts, 1);
  assert.ok(row?.ai_next_at);
  updateAiSettings({ dailyLimit: 0 });
  setAiCallerForTest(null);
  assert.equal(await drainAiQueue(), 0);
});

test("AI 返回解析：容错、钳制、非法项丢弃", () => {
  const v = parseVerdicts('说明文字 {"results":[{"index":0,"relevant":"true","score":9,"category":"乱写","risk":"严重"},{"index":7,"relevant":true,"score":2},{"index":1,"relevant":false,"score":"2.4","publisher":"media"}]}', [0, 1]);
  assert.equal(v.get(0)?.score, 5);
  assert.equal(v.get(0)?.category, "其他");
  assert.equal(v.get(0)?.risk, "none");
  assert.equal(v.get(1)?.score, 2);
  assert.equal(v.get(1)?.publisher, "media");
  assert.equal(v.size, 2);
  assert.throws(() => parseVerdicts("没有 JSON", [0]), /JSON/);
});

test("规则修改后重新匹配库内内容；规则预览不写库", () => {
  const p = project({ name: "峨眉山", keywords: ["峨眉山"] });
  ingestItems({ sourceId: "push", projectId: null, query: null, items: [{ url: "https://x.com/e1", title: "乐山大佛景区国庆限流" }, { url: "https://x.com/e2", title: "峨眉山金顶日出" }] });
  assert.equal(listMentions({}, { projectId: p.id }).total, 1);
  const preview = previewRule({ keywords: ["峨眉山", "乐山大佛"], mustWords: [], excludeWords: [] }, 30);
  assert.equal(preview.matched, 2);
  assert.equal(listMentions({}, { projectId: p.id }).total, 1, "预览不写库");
  updateProject(p.id, validateProjectInput({ keywords: ["峨眉山", "乐山大佛"] }, getProject(p.id)!));
  assert.equal(rematchProject(p.id, 30), 1);
  assert.equal(listMentions({}, { projectId: p.id }).total, 2);
});

test("专属源只对勾选它的项目生效；公共源可以按项目关闭", async () => {
  const sc = createSource(validateSourceInput({ name: "四川媒体", type: "so360", scope: "project", config: { sites: ["scol.com.cn"] } }));
  const a = project({ name: "九寨沟", keywords: ["九寨沟"], sourceIds: [sc.id], excludedSourceIds: ["bili"] });
  const b = project({ name: "西湖", keywords: ["西湖"] });
  const calls: string[] = [];
  setSearchRunnerForTest(async (source, query) => {
    calls.push(`${source.id}:${query}`);
    return [];
  });
  await runProject(a.id, "manual");
  await runProject(b.id, "manual");
  assert.deepEqual(calls.sort(), ["bili:西湖", `${sc.id}:九寨沟`, "so360:九寨沟", "so360:西湖"].sort());
});

test("转载折叠：同项目同标题指纹只显示一条并给出转载数", () => {
  const p = project({ name: "九寨沟", keywords: ["九寨沟"] });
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
  const folded = listMentions({}, { projectId: p.id, fold: true });
  assert.equal(folded.total, 2);
  assert.equal(folded.items.find((m) => m.item.title.includes("恢复开放"))?.dupCount, 1);
  assert.equal(listMentions({}, { projectId: p.id }).total, 3);
});

test("数据清理：按保留天数删舆情，无命中内容只留 30 天", () => {
  const p = project({ name: "九寨沟", keywords: ["九寨沟"] });
  ingestItems({ sourceId: "push", projectId: null, query: null, items: [{ url: "https://x.com/old", title: "九寨沟旧闻" }, { url: "https://x.com/none", title: "无关内容" }] });
  const future = new Date(Date.now() + 40 * 86_400_000);
  assert.deepEqual(cleanup(future), { mentions: 0, items: 1, runs: 0 });
  assert.equal(all("SELECT id FROM mentions WHERE project_id = ?", p.id).length, 1, "保留天数为 0 时舆情永久保存");
});
