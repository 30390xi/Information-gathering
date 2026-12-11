#!/usr/bin/env node
// 舆情采集器（桌面版）的后台：常驻运行本机采集器（../local-collector.mjs），并在 127.0.0.1 上提供控制窗口（panel.html）。
//   由 launch.mjs 在后台启动（双击「启动采集器」/「舆情采集器.app」）；开机自启时带 --background，不弹窗口。
//   同一台电脑只运行一个：固定端口 18790 被自己占着时，把控制窗口叫出来就退出。
//   设置在数据目录（默认 ~/.yuqing-collector）的 collector.json；日志在 logs/ 下按天一个文件，保留 14 天。
//   控制接口只监听 127.0.0.1，要带启动时生成的口令（写在 panel.json 里，只有本机这个用户能读），并校验 Host，
//   网页里的脚本（包括 DNS 重绑定）调不了它。
//   --selftest：检查运行环境（Node、Playwright、浏览器、能不能连上舆情系统），打印结果后退出（排查问题、CI 用）。

import { createServer } from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, hostname, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import * as engine from "../local-collector.mjs";
import * as sys from "./platform.mjs";

const APP_DIR = dirname(fileURLToPath(import.meta.url));
/** 应用根目录：package.json、config.json（安装包里预先填好的地址和密钥）、node_modules 在这里 */
const ROOT = join(APP_DIR, "..", "..");
const MAIN = fileURLToPath(import.meta.url);
const LAUNCH = join(APP_DIR, "launch.mjs");
const HOME = process.env.YQ_COLLECTOR_HOME || process.env.PROFILE_DIR || join(homedir(), ".yuqing-collector");
const PREFERRED_PORT = Number(process.env.YQ_PANEL_PORT) || 18790;
const ARGS = new Set(process.argv.slice(2));
const SITE_IDS = Object.keys(engine.SITES);
const LOG_DIR = join(HOME, "logs");
const PANEL_FILE = join(HOME, "panel.json");
const CONFIG_FILE = join(HOME, "collector.json");

engine.configure({ home: HOME, kind: "app" });

/* ------------------------------------------------------------------ *
 * 设置
 * ------------------------------------------------------------------ */

const DEFAULTS = {
  serverUrl: "",
  apiKey: "",
  name: "",
  sites: [...SITE_IDS],
  intervalHours: 5,
  parallel: 4,
  browser: "auto",
  headless: false,
  perQuery: 20,
  /** 把读到的平台数据存进 debug/，页面改版读不到数据时发给开发人员排查 */
  debug: false,
  paused: false,
  lastRunAt: null,
  /** 用过的安装包配置（issuedAt），换了新安装包才重新导入 */
  bundleIssuedAt: null,
  /** Windows：写进开机启动项的命令（注册表读回来的中文路径不可靠，按这个判断位置变没变） */
  autostartCommand: null,
};

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

const conf = { ...DEFAULTS, ...(readJson(CONFIG_FILE) ?? {}) };

function saveConfig() {
  mkdirSync(HOME, { recursive: true });
  const tmp = `${CONFIG_FILE}.tmp`;
  writeFileSync(tmp, JSON.stringify(conf, null, 2), { mode: 0o600 });
  renameSync(tmp, CONFIG_FILE);
}

/** 安装包里预先填好的地址（和密钥）：第一次运行、或者换了新的安装包时导入 */
function importBundledConfig() {
  const b = readJson(join(ROOT, "config.json"));
  if (!b || typeof b !== "object" || !b.issuedAt || b.issuedAt === conf.bundleIssuedAt) return false;
  const url = engine.normalizeServerUrl(b.serverUrl);
  if (url) conf.serverUrl = url;
  if (typeof b.apiKey === "string" && b.apiKey.startsWith("yq_")) conf.apiKey = b.apiKey;
  conf.bundleIssuedAt = b.issuedAt;
  saveConfig();
  log(`已使用安装包里预先填好的舆情系统地址${b.apiKey ? "和接入密钥" : ""}：${conf.serverUrl}`);
  return true;
}

function applyConfig() {
  engine.configure({
    server: conf.serverUrl,
    apiKey: conf.apiKey,
    name: conf.name || hostname(),
    sites: conf.sites,
    parallel: conf.parallel,
    browser: conf.browser,
    headless: conf.headless,
    perQuery: conf.perQuery,
    intervalHours: conf.intervalHours,
    debugDir: conf.debug ? join(HOME, "debug") : "",
  });
}

/** 改设置：校验后保存，返回改了哪些 */
function updateConfig(body) {
  const changed = new Set();
  const set = (k, v) => {
    if (JSON.stringify(conf[k]) !== JSON.stringify(v)) {
      conf[k] = v;
      changed.add(k);
    }
  };
  if (body.serverUrl !== undefined) {
    const url = engine.normalizeServerUrl(body.serverUrl);
    if (String(body.serverUrl).trim() && !url) throw new Error("舆情系统地址不对，例如 http://192.168.1.10:8788");
    set("serverUrl", url);
  }
  // 密钥留空 = 不改（窗口里不回显已保存的密钥）
  if (typeof body.apiKey === "string" && body.apiKey.trim()) {
    const key = body.apiKey.trim();
    if (!/^yq_[\w-]{8,}$/.test(key)) throw new Error("接入密钥不对：应该以 yq_ 开头，请从舆情系统里完整复制");
    set("apiKey", key);
  }
  if (body.name !== undefined) set("name", String(body.name ?? "").trim().slice(0, 40));
  if (Array.isArray(body.sites)) set("sites", SITE_IDS.filter((s) => body.sites.includes(s)));
  const num = (v, min, max) => {
    const n = Math.round(Number(v));
    if (!Number.isFinite(n) || n < min || n > max) throw new Error(`数值要在 ${min}–${max} 之间`);
    return n;
  };
  if (body.intervalHours !== undefined) set("intervalHours", num(body.intervalHours, 1, 72));
  if (body.parallel !== undefined) set("parallel", num(body.parallel, 1, 4));
  if (body.perQuery !== undefined) set("perQuery", num(body.perQuery, 5, 50));
  if (body.browser !== undefined) set("browser", ["auto", "chrome", "msedge"].includes(body.browser) ? body.browser : "auto");
  if (body.headless !== undefined) set("headless", Boolean(body.headless));
  if (body.debug !== undefined) set("debug", Boolean(body.debug));
  if (changed.size) {
    saveConfig();
    applyConfig();
  }
  return changed;
}

/* ------------------------------------------------------------------ *
 * 日志：写文件 + 留最近 1500 条给控制窗口
 * ------------------------------------------------------------------ */

const ring = [];
let logSeq = 0;
const two = (n) => String(n).padStart(2, "0");
const localDay = (d) => `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
const localTime = (d) => `${localDay(d)} ${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`;

function addLog({ at, line }) {
  logSeq += 1;
  ring.push({ seq: logSeq, at, line });
  if (ring.length > 1500) ring.splice(0, ring.length - 1500);
  const d = new Date(at);
  try {
    mkdirSync(LOG_DIR, { recursive: true });
    appendFileSync(join(LOG_DIR, `collector-${localDay(d)}.log`), `${localTime(d)} ${line}\n`);
  } catch {
    /* 写不了日志不影响采集 */
  }
}
engine.onLog(addLog);
function log(line) {
  addLog({ at: new Date().toISOString(), line });
}

function cleanOldLogs() {
  const cutoff = Date.now() - 14 * 86_400_000;
  try {
    for (const f of readdirSync(LOG_DIR)) {
      const p = join(LOG_DIR, f);
      if (/^collector-\d{4}-\d\d-\d\d\.log$/.test(f) && statSync(p).mtimeMs < cutoff) rmSync(p, { force: true });
    }
  } catch {
    /* 目录还没有 */
  }
}

process.on("uncaughtException", (err) => log(`程序出错（已忽略，继续运行）：${err?.stack || err}`));
process.on("unhandledRejection", (err) => log(`程序出错（已忽略，继续运行）：${err?.stack || err}`));

/* ------------------------------------------------------------------ *
 * 连接状态、开机自启（缓存起来，控制窗口每两秒刷新一次，不用每次都查）
 * ------------------------------------------------------------------ */

let connection = { ok: null, message: "还没有填写舆情系统地址和接入密钥", at: null };
async function checkConnection() {
  if (!engine.isConfigured()) {
    connection = { ok: null, message: "还没有填写舆情系统地址和接入密钥", at: null };
    return connection;
  }
  const r = await engine.testConnection();
  const changed = r.ok !== connection.ok;
  // tasks：舆情系统里各平台有多少个要采的搜索词 / 景点页（窗口里显示在平台后面）
  connection = { ok: r.ok, message: r.message, at: new Date().toISOString(), tasks: r.info?.sites ?? null };
  if (changed || !r.ok) log(r.ok ? `连接正常：${r.message}` : `连不上舆情系统：${r.message}`);
  return connection;
}

const autostartCmd = () => ({ node: process.execPath, launch: LAUNCH, main: MAIN, app: sys.bundlePath(ROOT) });
let autostart = { supported: false, enabled: false, stale: false };

/** 开、关开机自启，记下写进去的命令（Windows 用它判断以后位置变没变） */
async function setAutostart(enabled) {
  autostart = await sys.setAutostart(enabled, autostartCmd(), { appRoot: ROOT });
  const command = enabled ? sys.windowsCommand(autostartCmd()) : null;
  if (conf.autostartCommand !== command) {
    conf.autostartCommand = command;
    saveConfig();
  }
  return autostart;
}

async function refreshAutostart() {
  try {
    autostart = await sys.getAutostart(autostartCmd(), { recorded: conf.autostartCommand });
    // 文件夹挪过位置：开机自启指向的还是老地方，按现在的位置重写
    if (autostart.enabled && autostart.stale && !sys.isTranslocated(ROOT)) {
      await setAutostart(true);
      log("采集器换了位置，已按现在的位置更新开机自启");
    }
  } catch (err) {
    autostart = { supported: false, enabled: false, stale: false, error: err.message };
  }
  return autostart;
}

/* ------------------------------------------------------------------ *
 * 控制窗口
 * ------------------------------------------------------------------ */

const token = randomBytes(18).toString("base64url");
let port = 0;

function panelUrl() {
  return `http://127.0.0.1:${port}/#t=${token}`;
}

function showPanel() {
  const browsers = engine.findBrowsers();
  const pick = browsers.find((b) => b.id === conf.browser) ?? browsers[0];
  sys.openAppWindow(panelUrl(), { browserPath: pick?.path, profileDir: join(HOME, "panel-browser") });
}

function hint(key) {
  return key ? `${key.slice(0, 7)}…${key.slice(-4)}` : "";
}

function stateView() {
  return {
    version: engine.VERSION,
    os: process.platform,
    hostname: hostname(),
    home: HOME,
    logsDir: LOG_DIR,
    appPath: sys.bundlePath(ROOT) ?? ROOT,
    translocated: sys.isTranslocated(ROOT),
    config: {
      serverUrl: conf.serverUrl,
      apiKeySet: Boolean(conf.apiKey),
      apiKeyHint: hint(conf.apiKey),
      name: conf.name,
      defaultName: hostname(),
      sites: conf.sites,
      intervalHours: conf.intervalHours,
      parallel: conf.parallel,
      browser: conf.browser,
      headless: conf.headless,
      perQuery: conf.perQuery,
      debug: conf.debug,
    },
    browsers: engine.findBrowsers(),
    autostart,
    service: {
      configured: engine.isConfigured(),
      paused: engine.schedule.paused,
      nextRunAt: engine.schedule.nextRunAt,
      lastRunAt: engine.schedule.lastRunAt,
      running: engine.state.running,
      round: engine.state.round,
      lastRound: engine.state.lastRound,
    },
    sites: SITE_IDS.map((id) => ({ id, name: engine.SITES[id].name, status: engine.siteStatuses()[id] ?? null, busy: engine.busySites()[id] ?? null })),
    connection,
    logSeq,
  };
}

function send(res, status, body, headers = {}) {
  const isJson = typeof body !== "string" && !Buffer.isBuffer(body);
  res.writeHead(status, {
    "content-type": isJson ? "application/json; charset=utf-8" : "text/plain; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    ...headers,
  });
  res.end(isJson ? JSON.stringify(body) : body);
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > 64 * 1024) throw new Error("请求太大");
    chunks.push(c);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  if (!text) return {};
  const v = JSON.parse(text);
  return v && typeof v === "object" ? v : {};
}

function tokenOk(req) {
  const got = Buffer.from(String(req.headers["x-token"] ?? ""));
  const want = Buffer.from(token);
  return got.length === want.length && timingSafeEqual(got, want);
}

const PANEL_CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

async function handle(req, res) {
  // 只认自己的地址：防 DNS 重绑定（别的网站把域名解析到 127.0.0.1 来调用这里的接口）
  const host = String(req.headers.host ?? "");
  if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return send(res, 403, "forbidden");
  const url = new URL(req.url ?? "/", `http://${host}`);
  const path = url.pathname;

  if (req.method === "GET" && (path === "/" || path === "/index.html")) {
    let html;
    try {
      html = readFileSync(join(APP_DIR, "panel.html"));
    } catch {
      return send(res, 500, "panel.html 不见了，请重新下载采集器");
    }
    return send(res, 200, html, { "content-type": "text/html; charset=utf-8", "content-security-policy": PANEL_CSP, "referrer-policy": "no-referrer" });
  }
  if (path === "/api/ping") return send(res, stopping ? 503 : 200, { app: "yuqing-collector", version: engine.VERSION, pid: process.pid, stopping });
  // 再次双击时 launch.mjs 叫出控制窗口：要带自定义请求头（网页跨域发不了），不用口令
  if (req.method === "POST" && path === "/api/show") {
    if (req.headers["x-yq-launch"] !== "1") return send(res, 403, { error: "forbidden" });
    showPanel();
    return send(res, 200, { ok: true });
  }
  if (!path.startsWith("/api/")) return send(res, 404, "not found");
  if (!tokenOk(req)) return send(res, 401, { error: "口令不对：请关掉这个窗口，重新双击「舆情采集器」打开" });

  try {
    if (req.method === "GET" && path === "/api/state") return send(res, 200, stateView());
    if (req.method === "GET" && path === "/api/logs") {
      const after = Number(url.searchParams.get("after")) || 0;
      return send(res, 200, { entries: ring.filter((e) => e.seq > after).slice(-500), seq: logSeq });
    }
    if (req.method !== "POST") return send(res, 405, { error: "method not allowed" });
    const body = await readBody(req);

    if (path === "/api/config") {
      const changed = updateConfig(body);
      if (changed.has("intervalHours")) engine.reschedule();
      if (changed.has("serverUrl") || changed.has("apiKey") || changed.has("name") || changed.has("sites")) {
        await checkConnection();
        void engine.heartbeat();
      }
      if (changed.size) log(`设置已保存（${[...changed].map((k) => CONFIG_LABEL[k] ?? k).join("、")}）`);
      return send(res, 200, stateView());
    }
    if (path === "/api/test") {
      const r = await engine.testConnection({ server: body.serverUrl ?? conf.serverUrl, apiKey: (typeof body.apiKey === "string" && body.apiKey.trim()) || conf.apiKey });
      return send(res, 200, r);
    }
    if (path === "/api/run") {
      engine.runNow({ sites: Array.isArray(body.sites) ? body.sites : null });
      return send(res, 202, stateView());
    }
    if (path === "/api/stop") {
      engine.stopRound();
      return send(res, 200, stateView());
    }
    if (path === "/api/pause") {
      conf.paused = Boolean(body.paused);
      saveConfig();
      engine.setPaused(conf.paused);
      log(conf.paused ? "已暂停定时采集（手动采集照样可以用）" : "已恢复定时采集");
      return send(res, 200, stateView());
    }
    if (path === "/api/login") {
      const site = String(body.site ?? "");
      if (!engine.SITES[site]) return send(res, 400, { error: "不认识的平台" });
      // 等浏览器窗口打开了再回复；窗口关掉后登录才算结束（不等）
      await new Promise((resolve, reject) => {
        engine.login(site, { onOpen: resolve }).then(resolve, (err) => {
          log(`打开${engine.SITES[site].name}的浏览器失败：${err.message}`);
          reject(err);
        });
      });
      return send(res, 200, stateView());
    }
    if (path === "/api/autostart") {
      await setAutostart(Boolean(body.enabled));
      log(autostart.enabled ? "已开启开机自动启动" : "已关闭开机自动启动");
      return send(res, 200, stateView());
    }
    if (path === "/api/open") {
      const target = body.what === "home" ? HOME : body.what === "debug" ? join(HOME, "debug") : LOG_DIR;
      sys.openFolder(target);
      return send(res, 200, { ok: true });
    }
    if (path === "/api/quit") {
      // 马上不再接新连接、ping 回 503：紧接着再双击会启动一个新的，不会把窗口叫到这个快退出的进程上
      stopping = true;
      send(res, 200, { ok: true });
      httpServer?.close();
      log("采集器已退出（从控制窗口）");
      setTimeout(() => void shutdown(0), 200);
      return;
    }
    return send(res, 404, { error: "接口不存在" });
  } catch (err) {
    return send(res, 400, { error: err?.message || String(err) });
  }
}

const CONFIG_LABEL = {
  serverUrl: "系统地址",
  apiKey: "接入密钥",
  name: "本机名称",
  sites: "采集平台",
  intervalHours: "采集间隔",
  parallel: "同时采集的平台数",
  perQuery: "每个搜索词的条数",
  browser: "浏览器",
  headless: "隐藏浏览器窗口",
  debug: "保存排查数据",
};

function writePanelFile() {
  mkdirSync(HOME, { recursive: true });
  writeFileSync(PANEL_FILE, JSON.stringify({ pid: process.pid, port, token, version: engine.VERSION, startedAt: new Date().toISOString() }), { mode: 0o600 });
}

function removePanelFile() {
  const info = readJson(PANEL_FILE);
  if (info?.pid === process.pid) rmSync(PANEL_FILE, { force: true });
}

/** 正在退出：ping 回 503，启动器当它不在运行 */
let stopping = false;
let shuttingDown = false;
/** 控制窗口的 HTTP 服务；退出时先关掉，端口马上空出来，紧接着再双击能启动新的 */
let httpServer = null;
async function shutdown(code) {
  if (shuttingDown) return;
  shuttingDown = true;
  stopping = true;
  httpServer?.close();
  engine.stopService();
  // 给正在采集的浏览器一点时间关掉
  await new Promise((r) => setTimeout(r, engine.state.running ? 3000 : 300));
  removePanelFile();
  process.exit(code);
}
process.on("SIGINT", () => void shutdown(0));
process.on("SIGTERM", () => void shutdown(0));

/** 端口被占着：是另一个采集器就把它的窗口叫出来，自己退出；不是就换一个空闲端口 */
async function otherInstance(p) {
  try {
    const r = await fetch(`http://127.0.0.1:${p}/api/ping`, { signal: AbortSignal.timeout(2000) });
    const d = await r.json();
    return r.ok && d?.app === "yuqing-collector";
  } catch {
    return false;
  }
}

function listen(server, p) {
  return new Promise((resolve, reject) => {
    const onError = (err) => {
      server.off("listening", onListening);
      reject(err);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve(server.address().port);
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(p, "127.0.0.1");
  });
}

async function startApp() {
  const background = ARGS.has("--background");
  const server = createServer((req, res) => {
    handle(req, res).catch((err) => {
      try {
        send(res, 500, { error: err?.message || String(err) });
      } catch {
        /* 连接已断 */
      }
    });
  });
  const showOther = async (p) => {
    if (!background) await fetch(`http://127.0.0.1:${p}/api/show`, { method: "POST", headers: { "x-yq-launch": "1" } }).catch(() => undefined);
    process.exit(0);
  };
  // 已经有一个在运行（固定端口被别的程序占了时它在 panel.json 记的端口上）：叫出它的窗口，自己退出
  const recorded = Number(readJson(PANEL_FILE)?.port);
  if (recorded && recorded !== PREFERRED_PORT && (await otherInstance(recorded))) await showOther(recorded);
  httpServer = server;
  try {
    port = await listen(server, PREFERRED_PORT);
  } catch (err) {
    if (err.code === "EADDRINUSE" && (await otherInstance(PREFERRED_PORT))) await showOther(PREFERRED_PORT);
    // 被别的程序占了，或者被 Windows 保留了（装了 Hyper-V、WSL、Docker 时会保留一段段端口，报 EACCES）：换一个空闲的
    port = await listen(server, 0);
    log(`固定端口 ${PREFERRED_PORT} 用不了（${err.code ?? err.message}），控制窗口改用端口 ${port}`);
  }
  writePanelFile();
  cleanOldLogs();
  log(`舆情采集器 ${engine.VERSION} 已启动（${process.platform === "win32" ? "Windows" : process.platform === "darwin" ? "macOS" : process.platform}，Node ${process.versions.node}），数据目录：${HOME}`);
  importBundledConfig();
  applyConfig();
  const browsers = engine.findBrowsers();
  if (!browsers.length) log("这台电脑上没找到 Chrome 或 Edge 浏览器：采集要用它，请先安装 Chrome（https://www.google.cn/chrome/）");
  if (sys.isTranslocated(ROOT)) log("提示：请把「舆情采集器」拖到「应用程序」文件夹，再从那里打开（现在是 macOS 临时放在只读位置运行的，开机自启记不住它）");
  engine.startService({
    lastRunAt: conf.lastRunAt,
    paused: conf.paused,
    firstDelayMs: 2 * 60_000,
    onRoundEnd: (at) => {
      conf.lastRunAt = at;
      saveConfig();
    },
  });
  void refreshAutostart();
  void checkConnection();
  setInterval(() => void checkConnection(), 10 * 60_000).unref();
  setInterval(() => void refreshAutostart(), 60_000).unref();
  // panel.json 被删了（清理软件）就补上，再次双击还能找到这里
  setInterval(() => {
    if (!existsSync(PANEL_FILE)) writePanelFile();
  }, 60_000).unref();
  if (!background) showPanel();
}

/* ------------------------------------------------------------------ *
 * 自检：node main.mjs --selftest（带 --browser 时真的打开一次浏览器）
 * ------------------------------------------------------------------ */

async function selftest() {
  const out = { ok: true, version: engine.VERSION, node: process.versions.node, platform: `${process.platform}-${process.arch}`, home: HOME, checks: [] };
  const check = async (name, fn, required = true) => {
    try {
      const detail = await fn();
      out.checks.push({ name, ok: true, detail });
    } catch (err) {
      out.checks.push({ name, ok: false, detail: err?.message || String(err) });
      if (required) out.ok = false;
    }
  };
  importBundledConfig();
  applyConfig();
  await check("playwright-core", async () => {
    const pw = await import("playwright-core").catch(() => import("playwright"));
    return typeof pw.chromium?.launchPersistentContext === "function" ? "可用" : "缺少 chromium";
  });
  const browsers = engine.findBrowsers();
  await check("浏览器", async () => {
    if (!browsers.length) throw new Error("没找到 Chrome 或 Edge");
    return browsers.map((b) => `${b.name}：${b.path}`).join("；");
  }, ARGS.has("--browser"));
  if (ARGS.has("--browser") && browsers.length) {
    await check("打开浏览器", async () => {
      const pw = await import("playwright-core").catch(() => import("playwright"));
      const dir = join(tmpdir(), `yq-selftest-${process.pid}`);
      const ctx = await pw.chromium.launchPersistentContext(dir, { executablePath: browsers[0].path, headless: true });
      try {
        const page = ctx.pages()[0] || (await ctx.newPage());
        await page.setContent("<title>采集器自检</title><p>ok</p>");
        return `${await page.title()}（${browsers[0].name} ${ctx.browser()?.version() ?? ""}）`.trim();
      } finally {
        await ctx.close();
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }
  if (engine.isConfigured()) {
    await check("连接舆情系统", async () => {
      const r = await engine.testConnection();
      if (!r.ok) throw new Error(r.message);
      return r.message;
    });
    await check("心跳", async () => {
      if (!(await engine.heartbeat())) throw new Error("心跳没有发出去");
      return "已发送";
    });
  }
  console.log(JSON.stringify(out, null, 2));
  process.exit(out.ok ? 0 : 1);
}

if (ARGS.has("--selftest")) {
  await selftest();
} else {
  await startApp().catch((err) => {
    log(`采集器启动失败：${err?.stack || err}`);
    process.exit(1);
  });
}
