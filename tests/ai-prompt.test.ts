import { freshDb } from "./setup.ts";
import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { closeDb, get, migrate, run } from "../src/server/db.ts";
import { createApp } from "../src/server/app.ts";
import { createProject, getProject, updateProject, validateProjectInput } from "../src/server/collect/projects.ts";
import { ingestItems } from "../src/server/collect/runner.ts";
import { buildSystemPrompt, drainAiQueue, keywordsForPrompt, reanalyzeEstimate, requeueMentions, roleSentence, setAiCallerForTest } from "../src/server/ai/sentiment.ts";
import { updateAiSettings } from "../src/server/settings.ts";
import { updateMention } from "../src/server/queries.ts";
import { DEFAULT_AI_ROLE, type AiPromptPreview, type ReanalyzeEstimate } from "../src/shared/types.ts";

beforeEach(() => {
  freshDb();
  setAiCallerForTest(null);
});

const app = createApp();
const json = (method: string, path: string, body?: unknown) =>
  app.request(path, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });

const BASE = { name: "九寨沟", description: "九寨沟风景名胜区", keywords: ["九寨沟", "九寨沟景区"] };

test("研判角色、补充提示词都留空时，提示词和以前一样", () => {
  const sys = buildSystemPrompt({ ...BASE, aiRole: "", aiPrompt: "" }, []);
  assert.ok(sys.startsWith(`${DEFAULT_AI_ROLE}下面是监测项目的信息`));
  assert.match(sys, /\n关键词：九寨沟、九寨沟景区\n/);
  assert.doesNotMatch(sys, /补充研判口径/);
  // 老调用方式（不带这两个字段）结果相同
  assert.equal(buildSystemPrompt(BASE, []), sys);
});

test("研判角色只替换开头一句；半句自动补成整句", () => {
  assert.equal(roleSentence(""), DEFAULT_AI_ROLE);
  assert.equal(roleSentence("  "), DEFAULT_AI_ROLE);
  assert.equal(roleSentence("电竞行业的舆情分析员"), "你是电竞行业的舆情分析员。");
  assert.equal(roleSentence("你是 KPL 职业联赛的舆情分析员！"), "你是 KPL 职业联赛的舆情分析员！");
  assert.equal(roleSentence("作为电竞舆情分析员，熟悉各战队"), "作为电竞舆情分析员，熟悉各战队。");
  const sys = buildSystemPrompt({ ...BASE, aiRole: "你是电竞行业的舆情分析员，熟悉 KPL 选手" }, []);
  assert.ok(sys.startsWith("你是电竞行业的舆情分析员，熟悉 KPL 选手。下面是监测项目的信息"));
  assert.doesNotMatch(sys, /文旅项目（景区、度假区、文旅企业等）的舆情分析员/);
  // 研判要求、输出格式照旧
  assert.match(sys, /【研判要求】/);
  assert.match(sys, /输出格式：\{"results"/);
});

test("补充提示词放在通用要求之后、人工校正例子和输出格式之前，并说明以它为准", () => {
  const tip = "「暖阳」指 KPL 选手暖阳，只讲天气、阳光的内容判为不相关\n讨论选手转会的按中性";
  const sys = buildSystemPrompt({ ...BASE, aiPrompt: tip }, ["「九寨沟景区发生游客冲突」→ 3 分（中评）"]);
  const at = (s: string) => sys.indexOf(s);
  assert.ok(at(tip) > 0, "补充提示词原样带上");
  assert.ok(at("【研判要求】") < at("【本项目的补充研判口径】"));
  assert.ok(at("平台为「投诉」") < at("【本项目的补充研判口径】"));
  assert.ok(at(tip) < at("【人工校正过的例子】"));
  assert.ok(at("【人工校正过的例子】") < at("输出格式："));
  assert.match(sys, /冲突时以这里为准/);
});

test("关键词库生成的超长规则串不原样进提示词，只说条数并举例；普通词太多时只列一部分", () => {
  const regions = Array.from({ length: 200 }, (_, i) => `地名${i}`);
  const topics = ["旅游", "景区", "文旅"];
  const combo = `(${regions.join(" || ")}) && (${topics.join(" || ")})`;
  const line = keywordsForPrompt(["布达拉宫", "大昭寺", combo, `(西藏 || 拉萨) && (高反 || 救援)`]);
  assert.equal(line, "布达拉宫、大昭寺；另有 2 条组合规则，例如 地名0+旅游、西藏+高反");
  assert.ok(line.length < 100);
  const many = Array.from({ length: 300 }, (_, i) => `景点名称${i}`);
  const short = keywordsForPrompt(many);
  assert.ok(short.length < 460, `太长：${short.length}`);
  assert.match(short, /^景点名称0、景点名称1、.* 等 300 个$/);
  // 规模和关键词库生成的项目相当时，系统提示词保持在 2000 字以内（原来上万字）
  const sys = buildSystemPrompt({ name: "西藏文旅（全域）", description: "", keywords: [...many, combo, combo.replace("旅游", "民宿")] }, []);
  assert.ok(sys.length < 2000, `系统提示词 ${sys.length} 字`);
});

test("项目保存：整理空白、超长报错、没传沿用原值", () => {
  const p = createProject(validateProjectInput({ ...BASE, aiRole: "  电竞行业的\n舆情分析员 ", aiPrompt: "第一条  \r\n\r\n\r\n\r\n第二条\t\n" }));
  assert.equal(p.aiRole, "电竞行业的 舆情分析员");
  assert.equal(p.aiPrompt, "第一条\n\n第二条");
  // 只改别的字段，研判口径不丢
  const q = updateProject(p.id, validateProjectInput({ description: "改了说明" }, getProject(p.id)!));
  assert.equal(q.aiPrompt, "第一条\n\n第二条");
  assert.equal(q.aiRole, "电竞行业的 舆情分析员");
  // 清空
  assert.equal(updateProject(p.id, validateProjectInput({ aiRole: "", aiPrompt: null }, q)).aiPrompt, "");
  assert.throws(() => validateProjectInput({ ...BASE, aiPrompt: "字".repeat(1001) }), /最多 1000 字（现在 1001 字）/);
  assert.throws(() => validateProjectInput({ ...BASE, aiRole: "字".repeat(201) }), /研判角色最多 200 字/);
  assert.throws(() => validateProjectInput({ ...BASE, aiPrompt: ["数组"] }), /必须是文字/);
  // 新建不填时为空
  const fresh = createProject(validateProjectInput({ name: "黄龙", keywords: ["黄龙"] }));
  assert.equal(fresh.aiRole, "");
  assert.equal(fresh.aiPrompt, "");
});

test("升级到 v10：已有项目的研判角色、补充提示词为空", () => {
  closeDb();
  migrate(9);
  const now = new Date().toISOString();
  run("INSERT INTO projects (id, name, keywords, created_at, updated_at) VALUES (1, '九寨沟', '[\"九寨沟\"]', ?, ?)", now, now);
  migrate(10);
  const p = getProject(1)!;
  assert.equal(p.aiRole, "");
  assert.equal(p.aiPrompt, "");
  assert.equal(get<{ user_version: number }>("PRAGMA user_version")?.user_version, 10);
});

test("研判时用项目自己的角色和补充提示词；规则串项目的长文片段对准命中的词", async () => {
  const p = createProject(
    validateProjectInput({
      name: "西藏文旅",
      keywords: ["(拉萨 || 林芝) && (旅游 || 民宿)"],
      aiRole: "西藏文旅舆情分析员",
      aiPrompt: "「阿里」指西藏阿里地区",
    }),
  );
  const filler = "本报讯今年以来各地持续推进重点工作，相关负责人介绍了有关情况。".repeat(60);
  ingestItems({
    sourceId: "push",
    projectId: null,
    query: null,
    items: [{ url: "https://x.com/tibet1", title: "一篇长报道", content: `${filler}林芝民宿入住率持续走高，游客点赞服务。${filler}` }],
  });
  updateAiSettings({ apiKey: "sk-test" });
  const prompts: { system: string; user: string }[] = [];
  setAiCallerForTest(async (pr) => {
    prompts.push(pr);
    return { content: JSON.stringify({ results: [{ index: 0, relevant: true, score: 4, category: "游客体验", risk: "none", publisher: "media", summary: "林芝民宿", reason: "正面" }] }), model: "test" };
  });
  assert.equal(await drainAiQueue(), 1);
  assert.equal(prompts.length, 1);
  assert.ok(prompts[0]!.system.startsWith("你是西藏文旅舆情分析员。"));
  assert.match(prompts[0]!.system, /「阿里」指西藏阿里地区/);
  const [item] = JSON.parse(prompts[0]!.user) as { text: string }[];
  // 原来规则串整串当一个词，对不上就取正文开头，这段话会被截掉
  assert.match(item!.text, /林芝民宿入住率持续走高/);
  assert.equal(get<{ n: number }>("SELECT COUNT(*) AS n FROM mentions WHERE project_id = ? AND ai_status = 'done'", p.id)?.n, 1);
});

test("改了口径后按发布时间重新研判最近几天，人工校正保留", () => {
  const p = createProject(validateProjectInput(BASE));
  const day = 86_400_000;
  const at = (ms: number) => new Date(Date.now() - ms).toISOString();
  ingestItems({
    sourceId: "push",
    projectId: p.id,
    query: null,
    items: [
      { url: "https://x.com/a", title: "九寨沟 新的", publishedAt: at(2 * 3_600_000) },
      { url: "https://x.com/b", title: "九寨沟 两天前", publishedAt: at(2 * day) },
      { url: "https://x.com/c", title: "九寨沟 十天前", publishedAt: at(10 * day) },
    ],
  });
  run("UPDATE mentions SET ai_status = 'done', relevant = 1, sentiment = 4, ai_at = ?", new Date().toISOString());
  const corrected = get<{ id: number }>("SELECT m.id FROM mentions m JOIN items i ON i.id = m.item_id WHERE i.title = '九寨沟 两天前'")!.id;
  updateMention(corrected, { manualScore: 1 });

  const est = reanalyzeEstimate(p.id);
  assert.deepEqual(est.windows, [
    { days: 1, count: 1 },
    { days: 3, count: 2 },
    { days: 7, count: 2 },
    { days: 30, count: 3 },
  ]);
  assert.equal(est.remainingToday, null, "AI 没配置时不显示额度");

  assert.equal(requeueMentions({ projectId: p.id, since: at(3 * day) }), 2);
  const rows = get<{ pending: number; manual: number }>(
    "SELECT SUM(ai_status = 'pending') AS pending, SUM(manual_sentiment IS NOT NULL) AS manual FROM mentions WHERE project_id = ?",
    p.id,
  )!;
  assert.equal(rows.pending, 2);
  assert.equal(rows.manual, 1, "人工校正还在");
  assert.equal(get<{ label: string }>("SELECT label FROM mentions WHERE id = ?", corrected)?.label, "negative", "重判期间仍按人工结论显示");
});

test("接口：保存研判口径、预估重判条数、按天数重判、预览提示词", async () => {
  const p = createProject(validateProjectInput(BASE));
  ingestItems({ sourceId: "push", projectId: p.id, query: null, items: [{ url: "https://x.com/1", title: "九寨沟初雪" }] });
  run("UPDATE mentions SET ai_status = 'done', relevant = 1, sentiment = 3, ai_at = ?", new Date().toISOString());

  let r = await json("PUT", `/api/projects/${p.id}`, { aiRole: "电竞行业的舆情分析员", aiPrompt: "「暖阳」指 KPL 选手" });
  assert.equal(r.status, 200);
  const saved = (await r.json()) as { aiRole: string; aiPrompt: string; rematched: number };
  assert.equal(saved.aiPrompt, "「暖阳」指 KPL 选手");
  assert.equal(saved.rematched, 0, "研判口径不影响关键词匹配");

  r = await json("PUT", `/api/projects/${p.id}`, { aiPrompt: "长".repeat(1001) });
  assert.equal(r.status, 400);
  assert.match(((await r.json()) as { error: string }).error, /最多 1000 字/);

  updateAiSettings({ apiKey: "sk-test", dailyLimit: 100 });
  r = await json("GET", `/api/projects/${p.id}/reanalyze-estimate`);
  const est = (await r.json()) as ReanalyzeEstimate;
  assert.equal(est.windows.find((w) => w.days === 1)?.count, 1);
  assert.equal(est.remainingToday, 99, "今天已研判 1 条");
  assert.equal((await json("GET", "/api/projects/9999/reanalyze-estimate")).status, 404);

  r = await json("POST", `/api/projects/${p.id}/reanalyze`, { days: 7 });
  assert.deepEqual(await r.json(), { queued: 1 });
  assert.equal(get<{ s: string }>("SELECT ai_status AS s FROM mentions")?.s, "pending");
  // 不带 days 时还是只重排失败的
  r = await json("POST", `/api/projects/${p.id}/reanalyze`, {});
  assert.deepEqual(await r.json(), { queued: 0 });

  // 预览用表单里还没保存的内容
  r = await json("POST", "/api/ai/prompt-preview", { projectId: p.id, name: "暖阳", description: "", keywords: ["暖阳"], aiRole: "", aiPrompt: "只讲天气的判为不相关" });
  const pv = (await r.json()) as AiPromptPreview;
  assert.ok(pv.system.startsWith(DEFAULT_AI_ROLE));
  assert.match(pv.system, /名称：暖阳/);
  assert.match(pv.system, /只讲天气的判为不相关/);
  assert.equal(pv.examples, 0);
  r = await json("POST", "/api/ai/prompt-preview", { aiPrompt: "长".repeat(1001) });
  assert.equal(r.status, 400);
});
