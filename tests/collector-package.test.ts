import { freshDb } from "./setup.ts";
import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { config } from "../src/server/config.ts";
import { createApp } from "../src/server/app.ts";
import { all } from "../src/server/db.ts";
import { readZip, readZipEntries, writeZip, ZipWriter, zipTail } from "../src/server/lib/zip.ts";
import { ensureRuntime, extractFromTarGz, readyRuntime, runtimeState, setRuntimeFetchForTest } from "../src/server/collector/runtime.ts";
import { ensurePackages, packageState } from "../src/server/collector/package.ts";

const app = createApp({ serveWeb: false });
const V = "v22.99.1";
let cache = "";

/** 拼一个 tar：普通文件、pax 扩展头里的长路径、目录（够测从压缩包里找文件） */
function tar(entries: { name: string; data?: Buffer; type?: string; pax?: string }[]): Buffer {
  const blocks: Buffer[] = [];
  const header = (name: string, size: number, type: string) => {
    const h = Buffer.alloc(512);
    h.write(name.slice(0, 100), 0, "utf8");
    h.write("0000755\0", 100);
    h.write("0000000\0", 108);
    h.write("0000000\0", 116);
    h.write(`${size.toString(8).padStart(11, "0")}\0`, 124);
    h.write("00000000000\0", 136);
    h.write("        ", 148);
    h.write(type, 156);
    h.write("ustar\0", 257);
    h.write("00", 263);
    let sum = 0;
    for (const b of h) sum += b;
    h.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
    return h;
  };
  const pad = (b: Buffer) => Buffer.concat([b, Buffer.alloc((512 - (b.length % 512)) % 512)]);
  for (const e of entries) {
    if (e.pax) {
      const rec = ` path=${e.pax}\n`;
      let len = rec.length + 2;
      len = rec.length + String(len).length;
      const body = Buffer.from(`${len}${rec}`);
      blocks.push(header("PaxHeader", body.length, "x"), pad(body));
    }
    const data = e.data ?? Buffer.alloc(0);
    blocks.push(header(e.name, data.length, e.type ?? "0"), pad(data));
  }
  blocks.push(Buffer.alloc(1024));
  return Buffer.concat(blocks);
}

const fakeNode = (label: string) => Buffer.from(`#!fake node ${label}\n${"x".repeat(5000)}`);
const files: Record<string, Buffer> = {};
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
let requests: string[] = [];
let corruptOnce = new Set<string>();

function serveFake(): void {
  files["win-x64/node.exe"] = fakeNode("win");
  files[`node-${V}-darwin-arm64.tar.gz`] = gzipSync(tar([{ name: `node-${V}/`, type: "5" }, { name: `node-${V}-darwin-arm64/bin/npm`, data: Buffer.from("npm") }, { name: "x", pax: `node-${V}-darwin-arm64/bin/node`, data: fakeNode("arm64") }]));
  files[`node-${V}-darwin-x64.tar.gz`] = gzipSync(tar([{ name: `./node-${V}-darwin-x64/bin/node`, data: fakeNode("x64") }]));
  const sums = Object.entries(files)
    .map(([n, b]) => `${sha(b)}  ${n}`)
    .join("\n");
  setRuntimeFetchForTest(async (url: string) => {
    requests.push(url);
    const u = new URL(url);
    if (u.pathname.endsWith("/index.json")) return Response.json([{ version: "v23.0.0", files: ["win-x64-exe", "osx-arm64-tar"] }, { version: V, files: ["win-x64-exe", "osx-arm64-tar"] }, { version: "v22.1.0", files: ["win-x64-exe", "osx-arm64-tar"] }]);
    if (u.pathname.endsWith(`/${V}/SHASUMS256.txt`)) return new Response(sums);
    const name = u.pathname.split(`/${V}/`)[1] ?? "";
    // 镜像站给的第一次是坏的：要换到下一个镜像
    if (corruptOnce.has(name) && u.host === "cdn.npmmirror.com") {
      corruptOnce.delete(name);
      return new Response("broken");
    }
    const body = files[name];
    return body ? new Response(new Uint8Array(body)) : new Response("not found", { status: 404 });
  });
}

before(() => {
  cache = mkdtempSync(join(tmpdir(), "yq-pkg-"));
  config.collectorCacheDir = cache;
});

after(() => {
  setRuntimeFetchForTest(null);
  config.collectorCacheDir = "";
  rmSync(cache, { recursive: true, force: true });
});

beforeEach(() => {
  freshDb();
  config.adminPassword = "";
  requests = [];
});

test("ZIP：边写边压缩 + 下载时追加文件；Mac 的可执行权限、中文文件名都在", async () => {
  const dir = mkdtempSync(join(tmpdir(), "yq-zip-"));
  try {
    const big = Buffer.alloc(3_000_000, "node-binary-");
    writeFileSync(join(dir, "node"), big);
    const chunks: Buffer[] = [];
    const zip = new ZipWriter(async (c) => {
      chunks.push(c);
    });
    await zip.addBuffer("舆情采集器/使用说明.txt", "说明");
    await zip.addFile("舆情采集器/runtime/node", join(dir, "node"), 0o755);
    const body = Buffer.concat(chunks);
    assert.equal(body.length, zip.bodyLength);
    const { cd, count } = zip.centralDirectory();
    const whole = Buffer.concat([body, zipTail({ cd, count, bodyLength: zip.bodyLength }, [{ name: "舆情采集器/app/config.json", data: '{"a":1}', mode: 0o600 }])]);
    const entries = readZipEntries(whole);
    assert.deepEqual([...entries.keys()], ["舆情采集器/使用说明.txt", "舆情采集器/runtime/node", "舆情采集器/app/config.json"]);
    assert.ok(entries.get("舆情采集器/runtime/node")!.data.equals(big));
    assert.deepEqual([entries.get("舆情采集器/runtime/node")!.mode, entries.get("舆情采集器/app/config.json")!.mode, entries.get("舆情采集器/使用说明.txt")!.mode], [0o755, 0o600, null]);
    assert.ok(whole.length < big.length / 10, "压缩了");
    // 完整写完（finish）和一次性写（writeZip）也都读得回来
    const all2: Buffer[] = [];
    const z2 = new ZipWriter(async (c) => {
      all2.push(c);
    });
    await z2.addBuffer("a.txt", "A");
    await z2.finish();
    assert.equal(readZip(Buffer.concat(all2)).get("a.txt")!.toString(), "A");
    assert.equal(readZip(writeZip([{ name: "b.txt", data: "B" }])).get("b.txt")!.toString(), "B");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("从 .tar.gz 里取出一个文件：认 pax 长路径、./ 前缀，没有时报错", async () => {
  const dir = mkdtempSync(join(tmpdir(), "yq-tar-"));
  try {
    const big = Buffer.alloc(200_000, 7);
    writeFileSync(join(dir, "a.tgz"), gzipSync(tar([{ name: "pkg/README", data: Buffer.from("r") }, { name: "x", pax: "pkg/bin/node", data: big }, { name: "pkg/bin/other", data: Buffer.from("o") }])));
    await extractFromTarGz(join(dir, "a.tgz"), "pkg/bin/node", join(dir, "node"));
    assert.ok(readFileSync(join(dir, "node")).equals(big));
    writeFileSync(join(dir, "b.tgz"), gzipSync(tar([{ name: "./pkg/bin/node", data: Buffer.from("tiny") }])));
    await extractFromTarGz(join(dir, "b.tgz"), "pkg/bin/node", join(dir, "node2"));
    assert.equal(readFileSync(join(dir, "node2"), "utf8"), "tiny");
    await assert.rejects(extractFromTarGz(join(dir, "b.tgz"), "pkg/bin/missing", join(dir, "node3")), /压缩包里没有/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("运行环境：取 22 版最新版，按官方校验值核对（镜像给坏的换下一个），之后直接用缓存", async () => {
  serveFake();
  corruptOnce = new Set(["win-x64/node.exe"]);
  assert.equal(runtimeState().status, "idle");
  const r = await ensureRuntime();
  assert.equal(r.version, V);
  assert.ok(readFileSync(r.win).equals(files["win-x64/node.exe"]!));
  assert.ok(readFileSync(r.macArm).equals(fakeNode("arm64")), "从 pax 长路径里取出来的");
  assert.ok(readFileSync(r.macX64).equals(fakeNode("x64")));
  assert.equal(requests.filter((u) => u.endsWith("SHASUMS256.txt"))[0]!.startsWith("https://nodejs.org/"), true, "校验文件优先从官方取");
  assert.ok(requests.some((u) => u.startsWith("https://nodejs.org/") && u.endsWith("win-x64/node.exe")), "镜像站的坏文件校验不过，换到官方");
  assert.deepEqual(runtimeState(), { status: "ready", step: null, percent: 100, error: null, version: V });
  requests = [];
  assert.equal((await ensureRuntime()).version, V);
  assert.deepEqual(requests, [], "有缓存就不再下载");
  assert.equal(readyRuntime()?.version, V);
});

test("运行环境下载失败：报告原因和手工放文件的办法，再点一次会重试", async () => {
  const saved = config.collectorCacheDir;
  config.collectorCacheDir = mkdtempSync(join(tmpdir(), "yq-pkg-fail-"));
  try {
    setRuntimeFetchForTest(async () => new Response("down", { status: 503 }));
    await assert.rejects(ensureRuntime(), /查不到 Node\.js 的版本列表/);
    const st = packageState();
    assert.equal(st.status, "failed");
    assert.match(st.error ?? "", /HTTP 503.*放进服务器的 .* 目录后再点下载/);
    // 手工放好文件（指定版本）就能用
    config.collectorNodeVersion = V;
    serveFake();
    const dir = join(config.collectorCacheDir, "runtime", V);
    mkdirSync(dir, { recursive: true });
    for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name.split("/").pop()!), body);
    writeFileSync(join(dir, "SHASUMS256.txt"), Object.entries(files).map(([n, b]) => `${sha(b)}  ${n}`).join("\n"));
    setRuntimeFetchForTest(async () => new Response("offline", { status: 503 }));
    assert.equal((await ensureRuntime()).version, V, "不用上网");
  } finally {
    rmSync(config.collectorCacheDir, { recursive: true, force: true });
    config.collectorCacheDir = saved;
    config.collectorNodeVersion = "";
    serveFake();
  }
});

async function post(body: unknown) {
  const res = await app.request("/api/collector/packages", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}

async function download(url: string) {
  const res = await app.request(url);
  return { status: res.status, headers: res.headers, buf: Buffer.from(await res.arrayBuffer()) };
}

test("下载安装包：第一次先准备（202），好了给一次性链接；Windows 版和 Mac 版的结构、预先填好的地址和密钥", async () => {
  serveFake();
  assert.equal((await post({ os: "linux", serverUrl: "http://a" })).status, 400);
  assert.equal((await post({ os: "windows", serverUrl: "" })).status, 400);
  const first = await post({ os: "windows", serverUrl: "192.168.1.10:8788/#/settings/collector", withKey: true });
  if (first.status === 202) {
    assert.equal(first.json.status, "preparing");
    await ensurePackages();
  }
  assert.equal(packageState().status, "ready");
  assert.equal(all("SELECT id FROM api_keys").length, 0, "准备阶段不建密钥");

  const win = await post({ os: "windows", serverUrl: "192.168.1.10:8788/#/settings/collector", withKey: true });
  assert.equal(win.status, 200);
  assert.match(String(win.json.keyName), /^本机采集器安装包（Windows，\d\d-\d\d \d\d:\d\d）$/);
  const keys = all<{ name: string; scopes: string; project_ids: string | null }>("SELECT name, scopes, project_ids FROM api_keys");
  assert.deepEqual(keys.map((k) => [k.scopes, k.project_ids]), [['["ingest"]', null]], "只有推送权限");

  const got = await download(String(win.json.url));
  assert.equal(got.status, 200);
  assert.equal(got.headers.get("content-type"), "application/zip");
  assert.equal(Number(got.headers.get("content-length")), got.buf.length);
  assert.match(got.headers.get("content-disposition") ?? "", /filename\*=UTF-8''%E8%88%86%E6%83%85%E9%87%87%E9%9B%86%E5%99%A8-Windows\.zip/);
  assert.equal((await download(String(win.json.url))).status, 404, "链接只能用一次");

  const w = readZipEntries(got.buf);
  const names = [...w.keys()];
  for (const n of ["舆情采集器/启动采集器.cmd", "舆情采集器/使用说明.txt", "舆情采集器/runtime/node.exe", "舆情采集器/app/package.json", "舆情采集器/app/config.json", "舆情采集器/app/scripts/local-collector.mjs", "舆情采集器/app/scripts/collector-app/main.mjs", "舆情采集器/app/scripts/collector-app/launch.mjs", "舆情采集器/app/scripts/collector-app/platform.mjs", "舆情采集器/app/scripts/collector-app/panel.html", "舆情采集器/app/node_modules/playwright-core/package.json", "舆情采集器/app/node_modules/playwright-core/index.mjs"]) {
    assert.ok(names.includes(n), `缺少 ${n}`);
  }
  assert.ok(!names.some((n) => n.endsWith(".d.ts")), "不带类型声明");
  const cmd = w.get("舆情采集器/启动采集器.cmd")!.data;
  assert.ok(cmd.includes(Buffer.from('"runtime\\node.exe" "app\\scripts\\collector-app\\launch.mjs" %*\r\n')), "CRLF 行尾、相对路径启动");
  assert.ok(cmd.includes(Buffer.from('if "%HERE:~0,2%"=="\\\\" goto unc\r\n')), "网络共享文件夹给出说明");
  assert.ok(cmd.includes(Buffer.from('if not "%errorlevel%"=="0" goto failed\r\n')), "负数的退出码（崩溃）也算失败");
  assert.equal(cmd.toString("latin1").split("\r\n").every((l) => !l.includes("\n")), true, "没有单独的 LF");
  assert.ok(cmd.includes(Buffer.from("c7ebcfc8b0d1d1b9cbf5b0fc", "hex")), "中文提示是 GBK");
  assert.deepEqual([...w.get("舆情采集器/使用说明.txt")!.data.subarray(0, 3)], [0xef, 0xbb, 0xbf], "说明带 BOM");
  assert.ok(w.get("舆情采集器/runtime/node.exe")!.data.equals(files["win-x64/node.exe"]!));
  const cfg = JSON.parse(w.get("舆情采集器/app/config.json")!.data.toString()) as Record<string, string>;
  assert.equal(cfg.serverUrl, "http://192.168.1.10:8788");
  assert.match(cfg.apiKey!, /^yq_/);
  assert.equal(cfg.keyName, win.json.keyName);
  assert.ok(!Number.isNaN(Date.parse(cfg.issuedAt!)));
  const pkg = JSON.parse(w.get("舆情采集器/app/package.json")!.data.toString()) as { type: string; version: string };
  assert.equal(pkg.type, "module");
  assert.equal(pkg.version, (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version);

  // Mac 版，不带密钥
  const mac = await post({ os: "mac", serverUrl: "https://yq.example.com/yuqing/", withKey: false });
  assert.equal(mac.json.keyName, null);
  assert.equal(all("SELECT id FROM api_keys").length, 1, "不带密钥时不新建");
  const m = readZipEntries((await download(String(mac.json.url))).buf);
  const c = "舆情采集器/舆情采集器.app/Contents/";
  assert.equal(m.get(`${c}MacOS/collector`)!.mode, 0o755);
  assert.equal(m.get(`${c}Resources/runtime/node-arm64`)!.mode, 0o755);
  assert.equal(m.get(`${c}Resources/runtime/node-x64`)!.mode, 0o755);
  assert.equal(m.get(`${c}Resources/app/scripts/collector-app/main.mjs`)!.mode, 0o644);
  assert.equal(m.get(`${c}Resources/app/config.json`)!.mode, 0o600);
  assert.ok(m.get(`${c}Resources/runtime/node-arm64`)!.data.equals(fakeNode("arm64")));
  const launcher = m.get(`${c}MacOS/collector`)!.data.toString();
  assert.ok(launcher.startsWith("#!/bin/sh\n") && !launcher.includes("\r"), "Unix 行尾");
  assert.match(launcher, /sysctl -n hw\.optional\.arm64 2>\/dev\/null\)" = "1" \]; then NODE="\$RES\/runtime\/node-arm64"; else NODE="\$RES\/runtime\/node-x64"/, "按硬件选芯片（脚本在 Rosetta 下运行时 uname 会说 x86_64）");
  assert.match(launcher, /exec "\$NODE" "\$RES\/app\/scripts\/collector-app\/launch\.mjs" "\$@"/);
  const plist = m.get(`${c}Info.plist`)!.data.toString();
  assert.match(plist, /<key>CFBundleExecutable<\/key>\s*<string>collector<\/string>/);
  assert.match(plist, /<key>LSUIElement<\/key>\s*<true\/>/);
  assert.match(plist, /<key>LSArchitecturePriority<\/key>\s*<array>\s*<string>arm64<\/string>\s*<string>x86_64<\/string>/, "只有脚本的 App 默认会放在 Rosetta 下");
  assert.match(plist, /<key>NSLocalNetworkUsageDescription<\/key>/);
  const macCfg = JSON.parse(m.get(`${c}Resources/app/config.json`)!.data.toString()) as Record<string, unknown>;
  assert.deepEqual([macCfg.serverUrl, "apiKey" in macCfg], ["https://yq.example.com/yuqing", false]);
  assert.ok(m.has("舆情采集器/使用说明.txt"));
});
