/**
 * 本机采集器安装包的冒烟测试（GitHub Actions 的 Windows / macOS 机器上跑：node tests/smoke/collector-package.ts）。
 * 像用户一样走一遍：起一个舆情系统 → 准备安装包（真的下载并校验 Node.js 运行环境）→ 下载这台机器对应的安装包 →
 * 用系统自带的工具解压 → 用安装包里的启动文件在后台启动（Windows：启动采集器.cmd；Mac：open 舆情采集器.app）→
 * 舆情系统里登记上 → 自检（真的打开一次 Chrome）→ 开机自启开了又关 → 从控制接口退出。
 * 只在 Windows、macOS 上有意义；在别的系统上直接跳过。
 */
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

const IS_WIN = process.platform === "win32";
const IS_MAC = process.platform === "darwin";
if (!IS_WIN && !IS_MAC) {
  console.log("只在 Windows、macOS 上运行，跳过");
  process.exit(0);
}
// 会清空这台电脑上的 ~/.yuqing-collector（采集器的设置和各平台的登录状态），只在 CI 的临时机器上跑
if (process.env.CI !== "true") {
  console.log("这个测试会清空本机的 ~/.yuqing-collector（采集器的登录状态），只在 CI 上运行；确定要在这台电脑上跑，设置 CI=true");
  process.exit(0);
}

const work = mkdtempSync(join(tmpdir(), "yq-smoke-"));
process.env.YQ_SKIP_ENV_FILE = "1";
process.env.DATABASE_PATH = join(work, "yuqing.db");
process.env.ENABLE_SCHEDULER = "false";
process.env.COLLECTOR_CACHE_DIR = join(work, "cache");
process.env.COLLECTOR_NODE_MIRROR ||= "https://nodejs.org/dist";

const { closeDb, migrate } = await import("../../src/server/db.ts");
const { seedSources } = await import("../../src/server/collect/sources.ts");
const { createApp } = await import("../../src/server/app.ts");
const { ensurePackages, packageState } = await import("../../src/server/collector/package.ts");
const { listCollectors } = await import("../../src/server/collect/collectors.ts");
const { readZipEntries } = await import("../../src/server/lib/zip.ts");
const { serve } = await import("@hono/node-server");

migrate();
seedSources();
const app = createApp({ serveWeb: false });
const server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" });
await new Promise<void>((r) => server.once("listening", () => r()));
const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

const steps: { step: string; ok: boolean; detail: string }[] = [];
function record(step: string, ok: boolean, detail = "") {
  steps.push({ step, ok, detail });
  console.log(`${ok ? "✔" : "✘"} ${step}${detail ? `：${detail}` : ""}`);
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor<T>(fn: () => T | Promise<T>, ms: number, what: string): Promise<NonNullable<T>> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v as NonNullable<T>;
    if (Date.now() > end) throw new Error(`等了 ${ms / 1000} 秒还没有：${what}`);
    await sleep(500);
  }
}
/** 运行命令（异步：舆情系统就在这个进程里，同步等待会卡住它） */
function run(cmd: string, args: string[], opts: { cwd?: string; timeoutMs?: number } = {}): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd: opts.cwd, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let out = "";
    child.stdout.on("data", (c) => (out += c));
    child.stderr.on("data", (c) => (out += c));
    const timer = setTimeout(() => child.kill(), opts.timeoutMs ?? 120_000);
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ code: -1, out: `${out}${err.message}` });
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      resolve({ code, out });
    });
  });
}

const home = join(homedir(), ".yuqing-collector");
const panelFile = join(home, "panel.json");
const panelInfo = () => JSON.parse(readFileSync(panelFile, "utf8")) as { pid: number; port: number; token: string };
async function panel(method: string, path: string, body?: unknown) {
  const { port, token } = panelInfo();
  const res = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { "x-token": token, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  return (await res.json()) as Record<string, unknown>;
}

let failed = false;
try {
  // 1. 准备并下载安装包
  await app.request("/api/projects", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "九寨沟", keywords: ["九寨沟", "九寨沟+门票"] }) });
  const os = IS_WIN ? "windows" : "mac";
  const ask = () => app.request("/api/collector/packages", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ os, serverUrl: base, withKey: true }) });
  const t0 = Date.now();
  if ((await ask()).status === 202) await ensurePackages();
  const st = packageState();
  record("准备安装包（下载并校验 Node.js 运行环境、打包）", st.status === "ready", `${st.version}，${Math.round((Date.now() - t0) / 1000)} 秒`);
  const { url } = (await (await ask()).json()) as { url: string };
  const zipPath = join(work, `pkg-${os}.zip`);
  writeFileSync(zipPath, Buffer.from(await (await app.request(url)).arrayBuffer()));
  record("下载安装包", true, `${(readFileSync(zipPath).length / 1024 / 1024).toFixed(1)} MB`);

  // 2. 用系统自带的工具解压
  let out = join(work, "unzipped");
  if (IS_WIN) {
    // 资源管理器的「全部解压」（Shell.Application，和用户右键解压是同一套，验证中文文件名）；CopyHere 在后台复制，等文件数齐了再往下
    const files = readZipEntries(readFileSync(zipPath)).size;
    mkdirSync(out, { recursive: true });
    const ps = (script: string) => run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `$ErrorActionPreference = 'Stop'; ${script}`], { timeoutMs: 300_000 });
    const explorer = await ps(
      `$s = New-Object -ComObject Shell.Application; $s.NameSpace('${out}').CopyHere($s.NameSpace('${zipPath}').Items(), 20); ` +
        `for ($i = 0; $i -lt 240; $i++) { if ((Get-ChildItem -LiteralPath '${out}' -Recurse -File -ErrorAction SilentlyContinue).Count -ge ${files}) { exit 0 }; Start-Sleep -Milliseconds 500 }; exit 3`,
    );
    const ok = explorer.code === 0 && existsSync(join(out, "舆情采集器", "app", "config.json"));
    const got = readdirSync(out, { recursive: true }).length;
    if (ok) record("用资源管理器的「全部解压」解压（中文文件名正确）", true, `${files} 个文件`);
    // 一个文件都没解出来：多半是这台 CI 机器上没有桌面会话、用不了资源管理器，不算安装包的问题
    else if (!got) console.log(`  资源管理器的解压在这台机器上用不了，改用 .NET 解压：${explorer.out.trim()}`);
    else record("用资源管理器的「全部解压」解压", false, `解出来的文件名不对：${readdirSync(out).join("、")}`);
    if (!ok) {
      // 资源管理器的解压用不了（CI 机器上没有桌面会话等）：换 .NET 的解压，接着测后面的
      out = join(work, "unzipped-dotnet");
      const dotnet = await ps(`Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::ExtractToDirectory('${zipPath}', '${out}')`);
      record("用 .NET 的 ZipFile 解压", dotnet.code === 0, dotnet.out.trim());
    }
  } else {
    const unzip = await run("ditto", ["-x", "-k", zipPath, out]);
    record("用 ditto（和访达的「归档实用工具」一样）解压", unzip.code === 0, unzip.out.trim());
  }
  const root = join(out, "舆情采集器");
  const appDir = IS_WIN ? join(root, "app") : join(root, "舆情采集器.app", "Contents", "Resources", "app");
  const runtime = IS_WIN ? join(root, "runtime", "node.exe") : join(root, "舆情采集器.app", "Contents", "Resources", "runtime", process.arch === "arm64" ? "node-arm64" : "node-x64");
  record("中文文件名解压正确", existsSync(join(appDir, "config.json")) && existsSync(runtime), appDir);
  const v = await run(runtime, ["--version"]);
  record("安装包里的 Node.js 能运行", v.code === 0, v.out.trim());
  if (IS_MAC) {
    const launcher = join(root, "舆情采集器.app", "Contents", "MacOS", "collector");
    record("启动脚本有执行权限", (await run("test", ["-x", launcher])).code === 0);
    const sig = await run("codesign", ["--verify", "--verbose", runtime]);
    record("node 的官方签名完好", sig.code === 0, sig.out.trim());
    const other = join(root, "舆情采集器.app", "Contents", "Resources", "runtime", process.arch === "arm64" ? "node-x64" : "node-arm64");
    const o = await run(process.arch === "arm64" ? "arch" : other, process.arch === "arm64" ? ["-x86_64", other, "--version"] : ["--version"]);
    console.log(`  另一种芯片的 node（arm64 机器上要 Rosetta）：${o.code === 0 ? o.out.trim() : "运行不了（这台机器不支持，正常）"}`);
    const gk = await run("spctl", ["--assess", "--type", "execute", "--verbose", runtime]);
    console.log(`  Gatekeeper 对 node 的评估：${gk.out.trim()}`);
  }

  // 3. 用安装包里的启动文件在后台启动（和双击一样，不带测试用的环境变量）
  rmSync(home, { recursive: true, force: true });
  const launched = IS_WIN
    ? await run("cmd.exe", ["/d", "/c", join(root, "启动采集器.cmd"), "--background"], { timeoutMs: 60_000 })
    : await run("open", ["-n", join(root, "舆情采集器.app"), "--args", "--background"], { timeoutMs: 60_000 });
  record(IS_WIN ? "运行「启动采集器.cmd」" : "用 open 打开「舆情采集器.app」（和双击一样）", launched.code === 0, launched.out.trim());
  await waitFor(() => existsSync(panelFile), 60_000, "后台采集器启动（panel.json）");
  record("后台采集器启动", true, `端口 ${panelInfo().port}`);

  // 4. 舆情系统里登记上，控制接口能用
  const c = await waitFor(() => listCollectors().find((x) => x.kind === "app"), 60_000, "舆情系统里登记采集器");
  record("舆情系统里登记上了", c.os === (IS_WIN ? "windows" : "mac"), `${c.name}，${c.os}，版本 ${c.version}，密钥「${c.keyName}」`);
  const state = await waitFor(async () => {
    const s = (await panel("GET", "/api/state")) as { connection: { ok: boolean | null; message: string }; browsers: { name: string; path: string }[] };
    return s.connection.ok === null ? null : s;
  }, 60_000, "连接检查");
  record("控制窗口里显示已连接", state.connection.ok === true, state.connection.message);
  record("找到浏览器", state.browsers.length > 0, state.browsers.map((b) => `${b.name}：${b.path}`).join("；"));

  // 5. 自检：用安装包里的 Node 真的打开一次浏览器
  const self = await run(runtime, [join(appDir, "scripts", "collector-app", "main.mjs"), "--selftest", "--browser"], { timeoutMs: 120_000 });
  type Report = { ok: boolean; checks: { name: string; ok: boolean; detail: string }[] };
  const report = ((): Report | null => {
    try {
      return JSON.parse(self.out.slice(self.out.indexOf("{"))) as Report;
    } catch {
      return null;
    }
  })();
  for (const ch of report?.checks ?? []) record(`自检：${ch.name}`, ch.ok, ch.detail);
  record("自检通过", Boolean(report?.ok), report ? "" : self.out.slice(0, 2000));

  // 6. 开机自启：开了以后退出，再像登录时那样运行写进去的启动项，确认能把采集器带起来；最后关掉
  const on = (await panel("POST", "/api/autostart", { enabled: true })) as { autostart: { enabled: boolean; stale: boolean } };
  const plistPath = join(homedir(), "Library", "LaunchAgents", "cn.yuqing.collector.plist");
  const conf = JSON.parse(readFileSync(join(home, "collector.json"), "utf8")) as { autostartCommand: string | null };
  const shown = IS_WIN ? `${conf.autostartCommand}` : readFileSync(plistPath, "utf8");
  record("开启开机自启", on.autostart.enabled && !on.autostart.stale, shown.replace(/\s+/g, " ").slice(0, 500));
  if (IS_WIN) record("注册表里有这一项", (await run("reg", ["query", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run", "/v", "YuqingCollector"])).code === 0);
  const before = panelInfo().pid;
  await panel("POST", "/api/quit", {});
  await waitFor(() => !existsSync(panelFile), 30_000, "退出");
  if (IS_WIN) {
    // 登录时 Windows 按注册表里的命令行启动（和这里交给 cmd 的写法一样解析引号）
    const r = await new Promise<number | null>((resolve) => {
      const child = spawn("cmd.exe", ["/d", "/s", "/c", `"${conf.autostartCommand}"`], { windowsVerbatimArguments: true, stdio: "ignore", windowsHide: true });
      child.on("exit", resolve);
      child.on("error", () => resolve(-1));
    });
    record("按启动项的命令行运行", r === 0, String(conf.autostartCommand));
  } else {
    const uid = String(process.getuid?.() ?? "");
    const boot = await run("launchctl", ["bootstrap", `gui/${uid}`, plistPath]);
    record("launchctl 加载启动项（和登录时一样）", boot.code === 0, boot.out.trim());
  }
  await waitFor(() => {
    try {
      return existsSync(panelFile) && panelInfo().pid !== before;
    } catch {
      return false; // 正在写
    }
  }, 60_000, "启动项把采集器带起来");
  record("启动项把采集器在后台带起来了", true, `进程 ${panelInfo().pid}`);
  if (IS_MAC) await run("launchctl", ["bootout", `gui/${process.getuid?.() ?? ""}/cn.yuqing.collector`]);
  const off = (await panel("POST", "/api/autostart", { enabled: false })) as { autostart: { enabled: boolean } };
  record("关闭开机自启", !off.autostart.enabled && (IS_WIN || !existsSync(plistPath)));

  // 7. 退出
  await panel("POST", "/api/quit", {});
  await waitFor(() => !existsSync(panelFile), 30_000, "退出");
  record("从控制接口退出", true);
} catch (err) {
  record("出错", false, err instanceof Error ? err.stack ?? err.message : String(err));
} finally {
  // 失败时别留下后台进程
  try {
    if (existsSync(panelFile)) process.kill(panelInfo().pid);
  } catch {
    /* 已经退出 */
  }
  failed = steps.some((s) => !s.ok);
  const log = (() => {
    try {
      const dir = join(home, "logs");
      return IS_WIN ? execFileSync("cmd.exe", ["/d", "/c", "type", join(dir, "*.log")], { encoding: "utf8" }) : spawnSync("sh", ["-c", `cat "${dir}"/*.log`], { encoding: "utf8" }).stdout;
    } catch {
      return "";
    }
  })();
  if (log) console.log(`\n采集器日志：\n${log}`);
  server.close();
  // 收尾：先关数据库（Windows 上开着的文件删不掉）；清理失败不算测试失败
  closeDb();
  try {
    rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
  } catch (err) {
    console.log(`  临时目录没删掉（不影响结果）：${err instanceof Error ? err.message : String(err)}`);
  }
}
console.log(failed ? "\n有步骤没通过" : "\n全部通过");
process.exit(failed ? 1 : 0);
