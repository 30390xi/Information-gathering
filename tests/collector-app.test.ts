import { freshDb } from "./setup.ts";
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { serve, type ServerType } from "@hono/node-server";
import { config } from "../src/server/config.ts";
import { createApp } from "../src/server/app.ts";
import { listCollectors } from "../src/server/collect/collectors.ts";
import { readZipEntries } from "../src/server/lib/zip.ts";
import { ensurePackages } from "../src/server/collector/package.ts";
// @ts-expect-error 纯 JS 脚本，没有类型声明
import { macPlist, windowsCommand, WINDOWS_RUN_MAX } from "../scripts/collector-app/platform.mjs";

const app = createApp({ serveWeb: false });
let server: ServerType;
let base = "";
let work = "";
let appDir = "";
let home = "";
let panelPort = 0;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function freePort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
  const p = (s.address() as { port: number }).port;
  await new Promise<void>((r) => s.close(() => r()));
  return p;
}

async function waitFor<T>(fn: () => T | Promise<T>, ms = 15_000, what = "条件"): Promise<NonNullable<T>> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v as NonNullable<T>;
    if (Date.now() > end) throw new Error(`等不到${what}`);
    await sleep(100);
  }
}

const env = () => ({ ...process.env, HOME: work, YQ_COLLECTOR_HOME: home, YQ_PANEL_PORT: String(panelPort), XDG_CONFIG_HOME: join(work, "xdg") });
/** 运行 node 脚本（不能用 spawnSync：舆情系统就在测试进程里，同步等待会卡住它，子进程连不上） */
function runNode(args: string[], timeoutMs = 40_000): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { env: env(), stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => (stdout += c));
    child.stderr.on("data", (c) => (stderr += c));
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.on("exit", (status) => {
      clearTimeout(timer);
      resolve({ status, stdout, stderr });
    });
  });
}
const panelInfo = () => JSON.parse(readFileSync(join(home, "panel.json"), "utf8")) as { pid: number; port: number; token: string };

async function panel(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const { port, token } = panelInfo();
  const res = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { "x-token": token, "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    /* 网页 */
  }
  return { status: res.status, json, text, headers: res.headers };
}

/** 带自定义 Host 头的请求（fetch 改不了 Host） */
function rawGet(port: number, path: string, host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, headers: { host } }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on("error", reject);
    req.end();
  });
}

before(async () => {
  freshDb();
  config.adminPassword = "";
  work = mkdtempSync(join(tmpdir(), "yq-app-"));
  home = join(work, "home");
  config.collectorCacheDir = join(work, "cache");
  server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" });
  await new Promise<void>((r) => server.once("listening", () => r()));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  panelPort = await freePort();

  // 假的 Node 运行环境（只是占位，测试里用当前的 node 运行解压出来的应用）
  const rt = join(config.collectorCacheDir, "runtime", "v22.99.1");
  mkdirSync(rt, { recursive: true });
  for (const f of ["node.exe", "node-darwin-arm64", "node-darwin-x64"]) writeFileSync(join(rt, f), "fake");
  writeFileSync(join(rt, "ok.json"), "{}");
  await ensurePackages();
  await app.request("/api/projects", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "九寨沟", keywords: ["九寨沟"] }) });

  // 像用户一样：在后台下载 Windows 版安装包（带密钥），解压
  const post = await app.request("/api/collector/packages", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ os: "windows", serverUrl: base, withKey: true }) });
  const { url } = (await post.json()) as { url: string };
  const zip = Buffer.from(await (await app.request(url)).arrayBuffer());
  const out = join(work, "unzipped");
  for (const [name, e] of readZipEntries(zip)) {
    const p = join(out, name);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, e.data);
    if (e.mode) chmodSync(p, e.mode);
  }
  appDir = join(out, "舆情采集器", "app");
});

after(async () => {
  // 万一测试中途失败，别留下后台进程
  try {
    process.kill(panelInfo().pid);
  } catch {
    /* 已经退出 */
  }
  await new Promise<void>((r) => server.close(() => r()));
  config.collectorCacheDir = "";
  rmSync(work, { recursive: true, force: true });
});

test("桌面版：解压安装包后启动（后台运行），用上预先填好的地址和密钥连上舆情系统；控制窗口的接口要口令、只认本机地址", async () => {
  const launch = join(appDir, "scripts", "collector-app", "launch.mjs");
  const r = await runNode([launch, "--background"]);
  assert.equal(r.status, 0, r.stderr);
  // 开机自启的方式：启动器不等后台进程，马上退出
  await waitFor(() => existsSync(join(home, "panel.json")), 15_000, "后台启动");
  const info = panelInfo();
  assert.equal(info.port, panelPort);

  // 舆情系统里登记上了：桌面版、电脑名
  const c = await waitFor(() => listCollectors().find((x) => x.kind === "app"), 15_000, "采集器登记");
  assert.ok(c.name);
  assert.deepEqual(c.sites, ["douyin", "xhs", "ctrip", "heimao"]);

  // 口令、Host
  assert.equal((await fetch(`http://127.0.0.1:${info.port}/api/state`)).status, 401);
  assert.equal(await rawGet(info.port, "/api/ping", `evil.example.com:${info.port}`), 403, "DNS 重绑定：别的域名不认");
  assert.equal(await rawGet(info.port, "/api/ping", `localhost:${info.port}`), 200);
  const page = await panel("GET", "/");
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-security-policy") ?? "", /default-src 'none'/);
  assert.match(page.text, /<title>舆情采集器<\/title>/);
  assert.equal((await fetch(`http://127.0.0.1:${info.port}/api/show`, { method: "POST" })).status, 403, "叫出窗口要带启动器的请求头");

  const st = await waitFor(async () => {
    const s = (await panel("GET", "/api/state")).json as { connection: { ok: boolean | null; message: string; tasks: Record<string, number> | null } };
    return s.connection.ok === null ? null : s;
  }, 15_000, "连接检查");
  const s = st as unknown as { config: { serverUrl: string; apiKeySet: boolean; apiKeyHint: string; sites: string[] }; connection: { ok: boolean; message: string; tasks: Record<string, number> }; service: { configured: boolean; nextRunAt: string } };
  assert.deepEqual([s.config.serverUrl, s.config.apiKeySet, s.service.configured], [base, true, true]);
  assert.match(s.config.apiKeyHint, /^yq_.{4}….{4}$/, "密钥只给提示，不回显");
  assert.equal(s.connection.ok, true, s.connection.message);
  assert.deepEqual(s.connection.tasks, { douyin: 1, xhs: 1, heimao: 1 });
  assert.ok(Date.parse(s.service.nextRunAt) - Date.now() > 60_000, "刚启动不马上采，先给人登录的时间");
  assert.ok(!JSON.stringify(st).includes(JSON.parse(readFileSync(join(appDir, "config.json"), "utf8")).apiKey), "接口里没有完整密钥");
});

test("桌面版：改设置（名称、平台、间隔）同步给舆情系统；密钥格式不对报错；暂停、开机自启、日志", async () => {
  const saved = await panel("POST", "/api/config", { name: "办公室电脑", sites: ["douyin", "xhs"], intervalHours: 3, parallel: 2 });
  assert.equal(saved.status, 200);
  assert.deepEqual((saved.json.config as { name: string; sites: string[]; intervalHours: number }).sites, ["douyin", "xhs"]);
  await waitFor(() => listCollectors().find((x) => x.name === "办公室电脑" && JSON.stringify(x.sites) === '["douyin","xhs"]'), 10_000, "舆情系统收到新的平台分工");
  const bad = await panel("POST", "/api/config", { apiKey: "abc" });
  assert.deepEqual([bad.status, bad.json.error], [400, "接入密钥不对：应该以 yq_ 开头，请从舆情系统里完整复制"]);
  assert.equal((await panel("POST", "/api/config", { intervalHours: 999 })).status, 400);
  const test1 = await panel("POST", "/api/test", { apiKey: "yq_nonexistent_key_000" });
  assert.match(String(test1.json.message), /接入密钥不对/, "测试连接可以先试没保存的密钥");

  await panel("POST", "/api/pause", { paused: true });
  const conf = JSON.parse(readFileSync(join(home, "collector.json"), "utf8")) as { paused: boolean; name: string; intervalHours: number; apiKey: string };
  assert.deepEqual([conf.paused, conf.name, conf.intervalHours], [true, "办公室电脑", 3]);
  assert.match(conf.apiKey, /^yq_/);
  await waitFor(() => listCollectors().find((x) => x.paused), 10_000, "暂停同步给舆情系统");

  const on = await panel("POST", "/api/autostart", { enabled: true });
  assert.equal((on.json.autostart as { enabled: boolean }).enabled, true);
  const autostartFile =
    process.platform === "darwin"
      ? join(work, "Library", "LaunchAgents", "cn.yuqing.collector.plist")
      : join(work, "xdg", "autostart", "yuqing-collector.desktop");
  assert.match(readFileSync(autostartFile, "utf8"), /main\.mjs/);
  await panel("POST", "/api/autostart", { enabled: false });
  assert.equal(existsSync(autostartFile), false);

  const logs = (await panel("GET", "/api/logs?after=0")).json as { entries: { line: string }[]; seq: number };
  const text = logs.entries.map((e) => e.line).join("\n");
  assert.match(text, /已使用安装包里预先填好的舆情系统地址和接入密钥/);
  assert.match(text, /设置已保存（本机名称、采集平台、采集间隔、同时采集的平台数）/);
  assert.match(text, /已暂停定时采集/);
  assert.equal(((await panel("GET", `/api/logs?after=${logs.seq}`)).json.entries as unknown[]).length, 0, "只给新的");
  assert.ok(existsSync(join(home, "logs")), "也写进日志文件");
});

test("桌面版：再启动一个会自己退出（同一台电脑只运行一个）；自检；从控制窗口退出", async () => {
  const main = join(appDir, "scripts", "collector-app", "main.mjs");
  const second = await runNode([main, "--background"]);
  assert.equal(second.status, 0);
  const launch = await runNode([join(appDir, "scripts", "collector-app", "launch.mjs"), "--background"]);
  assert.equal(launch.status, 0, "已经在运行：启动器直接退出");

  const self = await runNode([main, "--selftest"]);
  const report = JSON.parse(self.stdout) as { ok: boolean; checks: { name: string; ok: boolean; detail: string }[] };
  assert.equal(report.ok, true, self.stdout);
  const byName = Object.fromEntries(report.checks.map((x) => [x.name, x]));
  assert.equal(byName["playwright-core"]!.ok, true, "用的是安装包里自带的 playwright-core");
  assert.equal(byName["连接舆情系统"]!.ok, true);
  assert.equal(byName["心跳"]!.ok, true);

  const pid = panelInfo().pid;
  assert.equal((await panel("POST", "/api/quit", {})).status, 200);
  await waitFor(() => !existsSync(join(home, "panel.json")), 10_000, "退出");
  await waitFor(() => {
    try {
      process.kill(pid, 0);
      return false;
    } catch {
      return true;
    }
  }, 10_000, "后台进程结束");
});

test("退出后马上再双击：不会把窗口叫到正在退出的那个进程上，会启动一个新的", async () => {
  const launch = join(appDir, "scripts", "collector-app", "launch.mjs");
  assert.equal((await runNode([launch, "--background"])).status, 0);
  await waitFor(() => existsSync(join(home, "panel.json")), 15_000, "后台启动");
  const first = panelInfo();
  await panel("POST", "/api/quit", {});
  assert.equal((await runNode([launch, "--background"])).status, 0);
  const second = await waitFor(() => {
    try {
      const p = panelInfo();
      return p.pid !== first.pid ? p : null;
    } catch {
      return null;
    }
  }, 15_000, "新的后台进程");
  assert.notEqual(second.pid, first.pid);
  assert.equal((await fetch(`http://127.0.0.1:${second.port}/api/ping`)).status, 200);
  await panel("POST", "/api/quit", {});
  await waitFor(() => !existsSync(join(home, "panel.json")), 10_000, "退出");
});

test("开机自启的写法：Windows 注册表项带引号的完整路径，Mac 的启动项按 XML 转义", () => {
  const cmd = { node: "C:\\Program Files\\舆情 采集器\\runtime\\node.exe", launch: "C:\\Program Files\\舆情 采集器\\app\\scripts\\collector-app\\launch.mjs", main: "/Applications/舆情采集器 & 工具.app/Contents/Resources/app/scripts/collector-app/main.mjs" };
  assert.equal(windowsCommand(cmd), '"C:\\Program Files\\舆情 采集器\\runtime\\node.exe" "C:\\Program Files\\舆情 采集器\\app\\scripts\\collector-app\\launch.mjs" --background');
  const plist = macPlist({ ...cmd, node: "/Applications/舆情采集器 & 工具.app/Contents/Resources/runtime/node-arm64", app: "/Applications/舆情采集器 & 工具.app" }) as string;
  assert.match(plist, /<array>\s*<string>\/usr\/bin\/open<\/string>\s*<string>-g<\/string>\s*<string>\/Applications\/舆情采集器 &amp; 工具\.app<\/string>\s*<string>--args<\/string>\s*<string>--background<\/string>\s*<\/array>/, "登录时像双击一样打开 App（本地网络等权限记在 App 名下）");
  assert.match(plist, /<key>AssociatedBundleIdentifiers<\/key>\s*<array>\s*<string>cn\.yuqing\.collector<\/string>/);
  assert.match(plist, /<key>RunAtLoad<\/key>\s*<true\/>/);
  const dev = macPlist({ ...cmd, node: "/usr/local/bin/node", app: null }) as string;
  assert.match(dev, /<string>\/usr\/local\/bin\/node<\/string>\s*<string>\/Applications\/舆情采集器 &amp; 工具\.app\/Contents\/Resources\/app\/scripts\/collector-app\/main\.mjs<\/string>\s*<string>--background<\/string>/, "不是从 .app 运行的直接跑 main.mjs");
  assert.doesNotMatch(dev, /AssociatedBundleIdentifiers/);
  assert.ok(windowsCommand(cmd).length < WINDOWS_RUN_MAX, "一般的路径不超过注册表启动项的长度");
});

test("启动不了时（端口被别的程序占着）换一个端口；panel.json 记着实际端口，启动器能找到", async () => {
  const blocker = createServer((_req, res) => res.end("not ours"));
  await new Promise<void>((r) => blocker.listen(panelPort, "127.0.0.1", () => r()));
  try {
    const launch = join(appDir, "scripts", "collector-app", "launch.mjs");
    assert.equal((await runNode([launch, "--background"])).status, 0);
    await waitFor(() => existsSync(join(home, "panel.json")), 15_000, "后台启动");
    const info = panelInfo();
    assert.notEqual(info.port, panelPort);
    const logs = (await panel("GET", "/api/logs?after=0")).json as { entries: { line: string }[] };
    assert.ok(logs.entries.some((e) => e.line.includes(`固定端口 ${panelPort} 用不了（EADDRINUSE）`)), "日志里说明换了端口");
    assert.equal((await runNode([launch, "--background"])).status, 0, "第二次双击找到换过的端口");
    const before = panelInfo();
    assert.equal((await runNode([join(appDir, "scripts", "collector-app", "main.mjs"), "--background"])).status, 0, "直接再启动后台也认得出已经在运行");
    assert.deepEqual(panelInfo(), before, "没有第二个");
    assert.equal((await panel("POST", "/api/quit", {})).status, 200);
    await waitFor(() => !existsSync(join(home, "panel.json")), 10_000, "退出");
  } finally {
    await new Promise<void>((r) => blocker.close(() => r()));
  }
});
