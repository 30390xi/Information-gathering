import { freshDb } from "./setup.ts";
import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { config } from "../src/server/config.ts";
import { createApp } from "../src/server/app.ts";
import { setSearchRunnerForTest } from "../src/server/collect/search/index.ts";

const app = createApp({ serveWeb: false });

beforeEach(() => {
  freshDb();
  config.adminPassword = "";
  setSearchRunnerForTest(async () => []);
});

afterEach(() => {
  config.adminPassword = "";
});

async function call(method: string, path: string, opts: { body?: unknown; headers?: Record<string, string> } = {}) {
  const res = await app.request(path, {
    method,
    headers: { "content-type": "application/json", ...(opts.headers ?? {}) },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  const text = await res.text();
  let json: unknown = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* 非 JSON（CSV） */
  }
  return { status: res.status, json: json as Record<string, unknown> & { data?: unknown }, text, headers: res.headers };
}

test("设置了 ADMIN_PASSWORD：未登录 401，登录后凭 Cookie 访问，密码错误 401", async () => {
  config.adminPassword = "s3cret";
  assert.equal((await call("GET", "/api/projects")).status, 401);
  assert.deepEqual((await call("GET", "/api/auth/status")).json, { required: true, loggedIn: false });
  assert.equal((await call("POST", "/api/auth/login", { body: { password: "wrong" } })).status, 401);
  const ok = await call("POST", "/api/auth/login", { body: { password: "s3cret" } });
  assert.equal(ok.status, 200);
  const cookie = ok.headers.get("set-cookie")!.split(";")[0]!;
  assert.match(cookie, /^yq_session=/);
  assert.equal((await call("GET", "/api/projects", { headers: { cookie } })).status, 200);
  assert.equal((await call("GET", "/api/projects", { headers: { cookie: "yq_session=forged.sig" } })).status, 401);
});

test("项目接口：创建校验、更新、导出 CSV", async () => {
  assert.match(String((await call("POST", "/api/projects", { body: { name: "空项目" } })).json.error), /主体词/);
  const created = await call("POST", "/api/projects", { body: { name: "九寨沟", keywords: "九寨沟\n九寨沟景区" } });
  assert.equal(created.status, 200);
  const id = created.json.id as number;
  assert.deepEqual(created.json.keywords, ["九寨沟", "九寨沟景区"]);
  const updated = await call("PUT", `/api/projects/${id}`, { body: { excludeWords: ["招聘"], intervalHours: 6 } });
  assert.deepEqual(updated.json.excludeWords, ["招聘"]);
  assert.equal(updated.json.intervalHours, 6);
  const res = await app.request(`/api/projects/${id}/export.csv`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type") ?? "", /text\/csv/);
  const bytes = new Uint8Array(await res.arrayBuffer());
  assert.deepEqual([...bytes.slice(0, 3)], [0xef, 0xbb, 0xbf], "带 BOM，Excel 打开不乱码");
  assert.ok(new TextDecoder().decode(bytes).startsWith("项目,标题,链接"));
});

test("开放接口：密钥鉴权、权限、项目范围、推送与增量同步", async () => {
  const p1 = (await call("POST", "/api/projects", { body: { name: "九寨沟", keywords: ["九寨沟"] } })).json.id as number;
  const p2 = (await call("POST", "/api/projects", { body: { name: "峨眉山", keywords: ["峨眉山"] } })).json.id as number;
  const reader = (await call("POST", "/api/apikeys", { body: { name: "平台只读", scopes: ["read"], projectIds: [p1] } })).json;
  const writer = (await call("POST", "/api/apikeys", { body: { name: "数据推送", scopes: ["ingest", "read"] } })).json;
  const readKey = { authorization: `Bearer ${reader.key as string}` };
  const writeKey = { authorization: `Bearer ${writer.key as string}` };

  assert.equal((await call("GET", "/open/v1/projects")).status, 401);
  assert.equal((await call("GET", "/open/v1/projects", { headers: { authorization: "Bearer yq_wrong" } })).status, 401);
  const projects = (await call("GET", "/open/v1/projects", { headers: readKey })).json.data as { id: number }[];
  assert.deepEqual(projects.map((p) => p.id), [p1], "只读密钥限定了项目");
  assert.equal((await call("GET", `/open/v1/projects/${p2}/mentions`, { headers: readKey })).status, 404);

  const denied = await call("POST", "/open/v1/ingest", { headers: readKey, body: { items: [] } });
  assert.equal(denied.status, 403);
  const pushed = await call("POST", "/open/v1/ingest", {
    headers: writeKey,
    body: {
      items: [
        { url: "https://m.example.com/1", title: "九寨沟游客投诉排队", publishedAt: 1764900000, platform: "forum", metrics: { likes: 5 } },
        { url: "https://m.example.com/2", title: "峨眉山猴子抢包" },
        { url: "not-a-url", title: "坏数据" },
      ],
    },
  });
  assert.deepEqual(pushed.json.data, { accepted: 2, rejected: 1, inserted: 2, matched: 2, blocked: 0 });

  const list = await call("GET", "/open/v1/mentions", { headers: readKey });
  const rows = list.json.data as { id: number; title: string; platform: string; metrics: { likes: number }; updatedAt: string; sentiment: string | null }[];
  assert.equal(list.json.total, 1);
  assert.equal(rows[0]!.title, "九寨沟游客投诉排队");
  assert.equal(rows[0]!.platform, "forum");
  assert.equal(rows[0]!.metrics.likes, 5);
  assert.equal(rows[0]!.sentiment, null, "还没研判");

  // 增量同步：人工校正后 updatedAt 变化，updated_since 能拉到
  const since = rows[0]!.updatedAt;
  assert.equal(((await call("GET", `/open/v1/mentions?updated_since=${encodeURIComponent(since)}`, { headers: readKey })).json.data as unknown[]).length, 0);
  await new Promise((r) => setTimeout(r, 5));
  await call("PATCH", `/api/mentions/${rows[0]!.id}`, { body: { manualScore: 1 } });
  const changed = (await call("GET", `/open/v1/mentions?updated_since=${encodeURIComponent(since)}`, { headers: readKey })).json.data as { score: number; sentimentText: string }[];
  assert.equal(changed.length, 1);
  assert.equal(changed[0]!.score, 1);
  assert.equal(changed[0]!.sentimentText, "差评");

  const detail = await call("GET", `/open/v1/mentions/${rows[0]!.id}`, { headers: readKey });
  assert.equal((detail.json.data as { content: string }).content, "");
  assert.equal((await call("GET", `/open/v1/projects/${p1}/stats?days=7`, { headers: readKey })).status, 200);

  // 吊销后立即失效
  await call("POST", `/api/apikeys/${reader.view && (reader.view as { id: number }).id}/revoke`);
  assert.equal((await call("GET", "/open/v1/projects", { headers: readKey })).status, 401);
  assert.equal((await call("GET", "/open/v1/openapi.json")).status, 200, "接口文档不需要密钥");
});

test("本机采集器任务：按项目与本机源（抖音/小红书/黑猫投诉）列出搜索词；没填携程景点页就没有携程任务", async () => {
  await call("POST", "/api/projects", { body: { name: "九寨沟", keywords: ["九寨沟", "九寨沟+门票"], excludedSourceIds: ["xhs"] } });
  const key = (await call("POST", "/api/apikeys", { body: { name: "采集器", scopes: ["ingest"] } })).json.key as string;
  const tasks = (await call("GET", "/open/v1/collector/tasks", { headers: { authorization: `Bearer ${key}` } })).json.data as { site: string; queries: string[]; options: { within: number } }[];
  assert.deepEqual(tasks.map((t) => t.site), ["douyin", "heimao"]);
  assert.deepEqual(tasks[0]!.queries, ["九寨沟", "九寨沟 门票"]);
  assert.deepEqual(tasks[1]!.queries, ["九寨沟", "九寨沟 门票"]);
  assert.equal(tasks[1]!.options.within, 180, "投诉默认看半年内的");
  const sources = (await call("GET", "/api/sources")).json as unknown as { id: string; available: boolean }[];
  assert.equal(sources.find((s) => s.id === "douyin")?.available, true, "采集器拉过任务即视为在线");
});

test("信息源：密钥打码、内置源不可删、配置校验", async () => {
  const created = await call("POST", "/api/sources", {
    body: { name: "采购接口", type: "api", platform: "other", scope: "public", config: { url: "https://data.example.com/search?q={{query}}", headers: { authorization: "Bearer real-secret" }, fieldMap: { title: "title", url: "link" } } },
  });
  assert.equal(created.status, 200);
  const cfg = created.json.config as { headers: Record<string, string> };
  assert.equal(cfg.headers.authorization, "••••••");
  // 不改密钥直接保存：打码值不会覆盖真实密钥
  const id = created.json.id as string;
  await call("PUT", `/api/sources/${id}`, { body: { name: "采购接口2", config: { ...cfg, url: "https://data.example.com/search?q={{query}}", fieldMap: { title: "title", url: "link" } } } });
  const { getSource } = await import("../src/server/collect/sources.ts");
  assert.equal((getSource(id)!.config.headers as Record<string, string>).authorization, "Bearer real-secret");
  assert.match(String((await call("DELETE", "/api/sources/so360")).json.error), /内置/);
  assert.match(String((await call("POST", "/api/sources", { body: { name: "坏", type: "api", config: { url: "https://x.com/s" } } })).json.error), /\{\{query\}\}/);
  assert.match(String((await call("POST", "/api/sources", { body: { name: "坏", type: "so360", config: { sites: ["不是域名"] } } })).json.error), /域名/);
});
