/**
 * 本机采集器安装包（在「本机采集器」页下载）：
 *   Windows：舆情采集器/启动采集器.cmd + runtime/node.exe + app/（采集器脚本、桌面版、playwright-core）
 *   Mac：舆情采集器/舆情采集器.app（Apple 芯片和 Intel 两个 node，启动脚本按芯片选）
 * 下载时在包里追加 app/config.json（预先填好舆情系统地址，可选带上新建的接入密钥），解压双击就能用。
 *
 * 打包很慢（要压缩上百 MB 的 Node 运行环境），所以压好的主体按「舆情系统版本 + 文件 + 运行环境」缓存在磁盘上，
 * 每次下载只在后面追加 config.json 和中央目录（zipTail），不用重新压缩。
 */
import { createHash, randomBytes } from "node:crypto";
import { createReadStream, createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, sep } from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { ZipWriter, zipTail } from "../lib/zip.ts";
import { VERSION } from "../version.ts";
import { collectorCacheDir, ensureRuntime, readyRuntime, runtimeHelp, runtimeState, type RuntimeFiles } from "./runtime.ts";
import { APP_NAME, infoPlist, macLauncher, readme, windowsCmd } from "./templates.ts";
import type { CollectorPackageOs, CollectorRuntimeState } from "../../shared/types.ts";

const REPO = fileURLToPath(new URL("../../../", import.meta.url));
const APP_FILES = ["main.mjs", "launch.mjs", "platform.mjs", "panel.html"];
const ICON = join(REPO, "scripts", "collector-app", "AppIcon.icns");
/** 改了安装包的结构（启动文件、说明）时加一，让缓存失效 */
const LAYOUT = 1;

export const PACKAGE_FILENAME: Record<CollectorPackageOs, string> = { windows: `${APP_NAME}-Windows.zip`, mac: `${APP_NAME}-Mac.zip` };

function playwrightCoreDir(): string {
  return dirname(createRequire(import.meta.url).resolve("playwright-core/package.json"));
}

function walk(dir: string, out: string[] = []): string[] {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name !== "types") walk(p, out);
    } else if (e.isFile() && !e.name.endsWith(".d.ts")) out.push(p);
  }
  return out;
}

/** 应用文件：和仓库里一样的相对位置（scripts/…、node_modules/playwright-core/…），类型声明不要 */
export function appSources(): { rel: string; abs: string }[] {
  const out = [{ rel: "scripts/local-collector.mjs", abs: join(REPO, "scripts", "local-collector.mjs") }];
  for (const f of APP_FILES) out.push({ rel: `scripts/collector-app/${f}`, abs: join(REPO, "scripts", "collector-app", f) });
  const pw = playwrightCoreDir();
  for (const f of walk(pw).sort()) out.push({ rel: `node_modules/playwright-core/${relative(pw, f).split(sep).join("/")}`, abs: f });
  return out;
}

function appPackageJson(): string {
  return `${JSON.stringify({ name: "yuqing-collector", version: VERSION, private: true, type: "module", description: "舆情采集器（本机采集器桌面版）" }, null, 2)}\n`;
}

/** 缓存键：版本、运行环境、每个文件的大小和修改时间变了都重新打包 */
function cacheKey(runtime: RuntimeFiles): string {
  const h = createHash("sha256").update(`${LAYOUT}|${VERSION}|${runtime.version}`);
  for (const s of appSources()) {
    const st = statSync(s.abs);
    h.update(`|${s.rel}:${st.size}:${Math.round(st.mtimeMs)}`);
  }
  if (existsSync(ICON)) h.update(`|icon:${statSync(ICON).size}`);
  return h.digest("hex").slice(0, 16);
}

type Base = { body: string; cd: Buffer; count: number; bodyLength: number };

const packagesRoot = () => join(collectorCacheDir(), "packages");

function loadBase(key: string, os: CollectorPackageOs): Base | null {
  const dir = join(packagesRoot(), key);
  try {
    const meta = JSON.parse(readFileSync(join(dir, `${os}.json`), "utf8")) as { count: number; bodyLength: number };
    const body = join(dir, `${os}.body`);
    if (statSync(body).size !== meta.bodyLength) return null;
    return { body, cd: readFileSync(join(dir, `${os}.cd`)), count: meta.count, bodyLength: meta.bodyLength };
  } catch {
    return null;
  }
}

/** 压安装包的主体（不含 config.json 和中央目录） */
async function buildBase(key: string, os: CollectorPackageOs, runtime: RuntimeFiles): Promise<Base> {
  const dir = join(packagesRoot(), key);
  mkdirSync(dir, { recursive: true });
  const bodyPath = join(dir, `${os}.body`);
  const ws = createWriteStream(`${bodyPath}.part`);
  const write = (chunk: Buffer) => new Promise<void>((done, fail) => ws.write(chunk, (err) => (err ? fail(err) : done())));
  const zip = new ZipWriter(write);
  const top = `${APP_NAME}/`;
  try {
    if (os === "windows") {
      await zip.addBuffer(`${top}启动采集器.cmd`, windowsCmd());
      await zip.addBuffer(`${top}使用说明.txt`, readme("windows", VERSION));
      await zip.addFile(`${top}runtime/node.exe`, runtime.win);
      for (const s of appSources()) await zip.addFile(`${top}app/${s.rel}`, s.abs);
      await zip.addBuffer(`${top}app/package.json`, appPackageJson());
    } else {
      const c = `${top}${APP_NAME}.app/Contents/`;
      const icon = existsSync(ICON);
      await zip.addBuffer(`${c}Info.plist`, infoPlist(VERSION, icon), 0o644);
      await zip.addBuffer(`${c}MacOS/collector`, macLauncher(), 0o755);
      if (icon) await zip.addFile(`${c}Resources/AppIcon.icns`, ICON, 0o644);
      await zip.addFile(`${c}Resources/runtime/node-arm64`, runtime.macArm, 0o755);
      await zip.addFile(`${c}Resources/runtime/node-x64`, runtime.macX64, 0o755);
      for (const s of appSources()) await zip.addFile(`${c}Resources/app/${s.rel}`, s.abs, 0o644);
      await zip.addBuffer(`${c}Resources/app/package.json`, appPackageJson(), 0o644);
      await zip.addBuffer(`${top}使用说明.txt`, readme("mac", VERSION), 0o644);
    }
    await new Promise<void>((done, fail) => ws.end((err?: Error | null) => (err ? fail(err) : done())));
  } catch (err) {
    ws.destroy();
    rmSync(`${bodyPath}.part`, { force: true });
    throw err;
  }
  const { cd, count } = zip.centralDirectory();
  writeFileSync(join(dir, `${os}.cd`), cd);
  writeFileSync(join(dir, `${os}.json`), JSON.stringify({ count, bodyLength: zip.bodyLength, version: VERSION, runtime: runtime.version, builtAt: new Date().toISOString() }));
  renameSync(`${bodyPath}.part`, bodyPath);
  return { body: bodyPath, cd, count, bodyLength: zip.bodyLength };
}

/* ------------------------------------------------------------------ *
 * 准备：先备好运行环境，再把两个安装包的主体压好；进度给页面轮询
 * ------------------------------------------------------------------ */

let building: { step: string; percent: number } | null = null;
let buildError: string | null = null;
let job: Promise<Record<CollectorPackageOs, Base>> | null = null;

function currentBases(): Record<CollectorPackageOs, Base> | null {
  const runtime = readyRuntime();
  if (!runtime) return null;
  const key = cacheKey(runtime);
  const windows = loadBase(key, "windows");
  const mac = loadBase(key, "mac");
  return windows && mac ? { windows, mac } : null;
}

/** 安装包准备到哪一步了：运行环境下载中 → 生成安装包 → 可以下载 */
export function packageState(): CollectorRuntimeState {
  const rt = runtimeState();
  if (building) return { status: "preparing", step: building.step, percent: building.percent, error: null, version: rt.version };
  if (rt.status === "preparing") return { ...rt, percent: rt.percent === null ? null : Math.round(rt.percent * 0.85) };
  if (job) return { status: "preparing", step: "准备中", percent: null, error: null, version: rt.version };
  if (buildError) return { status: "failed", step: null, percent: null, error: buildError, version: rt.version };
  if (rt.status === "failed") return { ...rt, error: `${rt.error}。${runtimeHelp(rt.version)}` };
  if (currentBases()) return { status: "ready", step: null, percent: 100, error: null, version: rt.version };
  return { status: "idle", step: null, percent: null, error: null, version: rt.version };
}

/** 备好两个安装包（已经有了马上返回）；页面上点下载时在后台调用，不用等 */
export function ensurePackages(): Promise<Record<CollectorPackageOs, Base>> {
  const ready = currentBases();
  if (ready) return Promise.resolve(ready);
  if (!job) {
    buildError = null;
    job = (async () => {
      const runtime = await ensureRuntime();
      const key = cacheKey(runtime);
      const out = {} as Record<CollectorPackageOs, Base>;
      for (const [i, os] of (["windows", "mac"] as const).entries()) {
        building = { step: `生成${os === "windows" ? " Windows" : " Mac"} 安装包`, percent: 85 + i * 7 };
        out[os] = loadBase(key, os) ?? (await buildBase(key, os, runtime));
      }
      // 旧版本的安装包缓存删掉
      for (const d of readdirSync(packagesRoot())) if (d !== key) rmSync(join(packagesRoot(), d), { recursive: true, force: true });
      return out;
    })()
      .catch((err: unknown) => {
        // 运行环境的错误由 runtimeState 报告（带手工下载的说明）；打包本身的错误记在这里
        if (runtimeState().status !== "failed") buildError = `生成安装包失败：${err instanceof Error ? err.message : String(err)}`;
        throw err;
      })
      .finally(() => {
        building = null;
        job = null;
      });
    job.catch(() => undefined);
  }
  return job;
}

/* ------------------------------------------------------------------ *
 * 下载：一次性的下载链接（10 分钟内有效），浏览器直接下载，能看到进度
 * ------------------------------------------------------------------ */

export type PackageConfig = { serverUrl: string; apiKey?: string; keyName?: string };
const tickets = new Map<string, { os: CollectorPackageOs; config: PackageConfig; expires: number }>();

export function issueDownload(os: CollectorPackageOs, config: PackageConfig): string {
  const now = Date.now();
  for (const [k, v] of tickets) if (v.expires < now) tickets.delete(k);
  const token = randomBytes(18).toString("base64url");
  tickets.set(token, { os, config, expires: now + 10 * 60_000 });
  return token;
}

/** 用下载链接取安装包：主体从缓存文件读，后面追加这次的 config.json；链接用过一次就作废 */
export function openDownload(token: string): { os: CollectorPackageOs; size: number; stream: Readable } | null {
  const t = tickets.get(token);
  if (!t || t.expires < Date.now()) return null;
  const bases = currentBases();
  if (!bases) return null;
  tickets.delete(token);
  const base = bases[t.os];
  const appDir = t.os === "windows" ? `${APP_NAME}/app/` : `${APP_NAME}/${APP_NAME}.app/Contents/Resources/app/`;
  const config = { ...t.config, issuedAt: new Date().toISOString() };
  const tail = zipTail(base, [{ name: `${appDir}config.json`, data: `${JSON.stringify(config, null, 2)}\n`, mode: t.os === "mac" ? 0o600 : undefined }]);
  async function* chunks() {
    for await (const c of createReadStream(base.body)) yield c as Buffer;
    yield tail;
  }
  return { os: t.os, size: base.bodyLength + tail.length, stream: Readable.from(chunks()) };
}
