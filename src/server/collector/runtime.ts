/**
 * 本机采集器安装包里的 Node.js 运行环境：Windows 版带 node.exe，Mac 版带 Apple 芯片和 Intel 芯片两个 node。
 * 第一次下载安装包时由服务器从镜像站下载（默认 npmmirror，失败再试 nodejs.org），
 * 按 Node.js 官方的 SHASUMS256.txt 校验（校验文件优先从 nodejs.org 取，镜像站被篡改也能发现），之后缓存起来直接用。
 * 服务器上不了网时，可以把这几个文件手工放进缓存目录（报错信息里有地址和目录）。
 */
import { createHash } from "node:crypto";
import { chmodSync, createReadStream, createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import { config } from "../config.ts";
import { dbPath } from "../db.ts";
import type { CollectorRuntimeState } from "../../shared/types.ts";

const OFFICIAL = "https://nodejs.org/dist";
const DEFAULT_MIRROR = "https://cdn.npmmirror.com/binaries/node";
/** 和舆情系统 CI 用的 Node 同一个大版本 */
const DEFAULT_MAJOR = 22;

export type RuntimeFiles = { version: string; win: string; macArm: string; macX64: string };

/** 一个要下载的文件：SHASUMS256.txt 里的名字、存成什么、Mac 版要从压缩包里取出的 node */
type Want = { key: keyof Omit<RuntimeFiles, "version">; sumName: (v: string) => string; label: string; out: string; extract?: (v: string) => string; weight: number };
const WANTS: Want[] = [
  { key: "win", sumName: () => "win-x64/node.exe", label: "Windows 版运行环境（node.exe，约 85 MB）", out: "node.exe", weight: 87 },
  { key: "macArm", sumName: (v) => `node-${v}-darwin-arm64.tar.gz`, label: "Mac 版运行环境（Apple 芯片，约 50 MB）", out: "node-darwin-arm64", extract: (v) => `node-${v}-darwin-arm64/bin/node`, weight: 50 },
  { key: "macX64", sumName: (v) => `node-${v}-darwin-x64.tar.gz`, label: "Mac 版运行环境（Intel 芯片，约 50 MB）", out: "node-darwin-x64", extract: (v) => `node-${v}-darwin-x64/bin/node`, weight: 51 },
];

/** 安装包相关的缓存目录：默认在数据库旁边（data/collector），内存数据库（测试）时放在系统临时目录 */
export function collectorCacheDir(): string {
  if (config.collectorCacheDir) return resolve(config.collectorCacheDir);
  const db = dbPath();
  return db === ":memory:" ? join(tmpdir(), "yuqing-collector-cache") : join(dirname(db), "collector");
}

const runtimeRoot = () => join(collectorCacheDir(), "runtime");

function mirrors(): string[] {
  const own = config.collectorNodeMirror.replace(/\/+$/, "");
  return [...new Set([own || DEFAULT_MIRROR, OFFICIAL])];
}

let state: CollectorRuntimeState = { status: "idle", step: null, percent: null, error: null, version: null };
let job: Promise<RuntimeFiles> | null = null;

/** 已经准备好的运行环境（最新的一个版本）；没有返回 null */
export function readyRuntime(): RuntimeFiles | null {
  let dirs: string[] = [];
  try {
    dirs = readdirSync(runtimeRoot()).filter((d) => /^v\d+\.\d+\.\d+$/.test(d));
  } catch {
    return null;
  }
  for (const v of dirs.sort(compareVersions).reverse()) {
    const dir = join(runtimeRoot(), v);
    if (!existsSync(join(dir, "ok.json"))) continue;
    const files = { version: v, win: join(dir, "node.exe"), macArm: join(dir, "node-darwin-arm64"), macX64: join(dir, "node-darwin-x64") };
    if (existsSync(files.win) && existsSync(files.macArm) && existsSync(files.macX64)) return files;
  }
  return null;
}

function compareVersions(a: string, b: string): number {
  const pa = a.slice(1).split(".").map(Number);
  const pb = b.slice(1).split(".").map(Number);
  for (let i = 0; i < 3; i += 1) if (pa[i] !== pb[i]) return (pa[i] ?? 0) - (pb[i] ?? 0);
  return 0;
}

export function runtimeState(): CollectorRuntimeState {
  // 不在准备中时以磁盘为准：上次失败后管理员手工放好了文件，也算准备好了
  if (state.status !== "preparing") {
    const r = readyRuntime();
    if (r) state = { status: "ready", step: null, percent: 100, error: null, version: r.version };
    else if (state.status === "ready") state = { status: "idle", step: null, percent: null, error: null, version: null };
  }
  return { ...state };
}

/** 准备运行环境：已经有了直接返回；正在准备就等同一个；失败了再调一次会重试 */
export function ensureRuntime(): Promise<RuntimeFiles> {
  const ready = readyRuntime();
  if (ready) return Promise.resolve(ready);
  if (!job) {
    job = prepare()
      .then((r) => {
        state = { status: "ready", step: null, percent: 100, error: null, version: r.version };
        return r;
      })
      .catch((err: unknown) => {
        state = { status: "failed", step: null, percent: null, error: err instanceof Error ? err.message : String(err), version: state.version };
        throw err;
      })
      .finally(() => {
        job = null;
      });
    // 调用方不一定等结果（后台准备、页面轮询进度）
    job.catch(() => undefined);
  }
  return job;
}

/** 测试用：换掉网络请求 */
let fetchImpl: ((url: string, init?: RequestInit) => Promise<Response>) | null = null;
export function setRuntimeFetchForTest(fn: typeof fetchImpl): void {
  fetchImpl = fn;
  state = { status: "idle", step: null, percent: null, error: null, version: null };
}

async function httpFetch(url: string, init: RequestInit = {}): Promise<Response> {
  if (fetchImpl) return fetchImpl(url, init);
  const proxy = url.startsWith("https:") ? config.httpsProxy || config.httpProxy : config.httpProxy;
  if (!proxy) return fetch(url, init);
  // 和采集一样走代理（包内 undici 的 fetch 配包内的 ProxyAgent，混用内置的会报错）
  const undici = (await import("undici")) as unknown as { fetch: typeof fetch; ProxyAgent: new (u: string) => unknown };
  return undici.fetch(url, { ...init, dispatcher: new undici.ProxyAgent(proxy) } as RequestInit);
}

async function fetchText(url: string): Promise<string> {
  const res = await httpFetch(url, { signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text();
}

/** 先试第一个镜像，不行再试下一个；都不行把每个的原因带上 */
async function fromMirrors<T>(fn: (base: string) => Promise<T>, list = mirrors()): Promise<T> {
  const errors: string[] = [];
  for (const base of list) {
    try {
      return await fn(base);
    } catch (err) {
      errors.push(`${new URL(base).host}：${err instanceof Error ? err.message : String(err)}`);
    }
  }
  throw new Error(errors.join("；"));
}

/** 要用的 Node.js 版本：配置里指定的，或者 22 版的最新版；查不到时用缓存目录里已有的 */
async function resolveVersion(): Promise<string> {
  const want = config.collectorNodeVersion.trim();
  if (/^v?\d+\.\d+\.\d+$/.test(want)) return want.startsWith("v") ? want : `v${want}`;
  const major = /^v?(\d+)$/.exec(want)?.[1] ? Number(/^v?(\d+)$/.exec(want)![1]) : DEFAULT_MAJOR;
  try {
    return await fromMirrors(async (base) => {
      const list = JSON.parse(await fetchText(`${base}/index.json`)) as { version: string; files?: string[] }[];
      const hit = list.find((r) => r.version.startsWith(`v${major}.`) && (r.files ?? []).includes("win-x64-exe") && (r.files ?? []).includes("osx-arm64-tar"));
      if (!hit) throw new Error(`没有 ${major} 版`);
      return hit.version;
    });
  } catch (err) {
    // 上不了网：用手工放进来的版本目录
    const local = existsSync(runtimeRoot()) ? readdirSync(runtimeRoot()).filter((d) => d.startsWith(`v${major}.`)).sort(compareVersions).pop() : undefined;
    if (local) return local;
    throw new Error(`查不到 Node.js 的版本列表（${err instanceof Error ? err.message : String(err)}）`);
  }
}

function sha256File(path: string): Promise<string> {
  return new Promise((done, fail) => {
    const h = createHash("sha256");
    createReadStream(path)
      .on("data", (c) => h.update(c))
      .on("end", () => done(h.digest("hex")))
      .on("error", fail);
  });
}

/** 下载停住（一直收不到数据）多久就放弃：网络或代理拦截大文件时，几分钟后才报 fetch failed 太久了 */
const STALL_MS = 60_000;

async function download(url: string, dest: string, onBytes: (n: number) => void): Promise<void> {
  const stall = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const kick = () => {
    clearTimeout(timer);
    timer = setTimeout(() => stall.abort(), STALL_MS);
  };
  const part = `${dest}.part`;
  kick();
  try {
    const res = await httpFetch(url, { signal: AbortSignal.any([stall.signal, AbortSignal.timeout(20 * 60_000)]) });
    if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
    const count = new Transform({
      transform(chunk: Buffer, _enc, cb) {
        kick();
        onBytes(chunk.length);
        cb(null, chunk);
      },
    });
    await pipeline(Readable.fromWeb(res.body as never), count, createWriteStream(part));
    renameSync(part, dest);
  } catch (err) {
    rmSync(part, { force: true });
    if (stall.signal.aborted) throw new Error(`${STALL_MS / 1000} 秒没有收到数据，下载停住了（网络不通，或者防火墙、代理拦截了大文件下载）`);
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/** 从 .tar.gz 里取出一个文件（边解压边找，不整个解压） */
export async function extractFromTarGz(tgz: string, wanted: string, dest: string): Promise<void> {
  const part = `${dest}.part`;
  const fh = await open(part, "w");
  let found = false;
  try {
    let buf: Buffer = Buffer.alloc(0);
    // 当前条目还剩多少数据、补齐到 512 字节的填充、是不是要的文件、长文件名（GNU L / pax x）的内容
    let entry: { left: number; pad: number; take: boolean; meta: Buffer[] | null; metaType: string } | null = null;
    let nextName: string | null = null;
    const norm = (n: string) => n.replace(/^\.\//, "");
    const str = (b: Buffer, start: number, len: number) => {
      const s = b.subarray(start, start + len);
      const z = s.indexOf(0);
      return s.subarray(0, z < 0 ? len : z).toString("utf8");
    };
    const sizeOf = (h: Buffer) => {
      if (h[124]! & 0x80) {
        let n = 0;
        for (let i = 125; i < 136; i += 1) n = n * 256 + h[i]!;
        return n;
      }
      return Number.parseInt(str(h, 124, 12).trim() || "0", 8);
    };
    outer: for await (const chunk of createReadStream(tgz).pipe(createGunzip())) {
      buf = buf.length ? Buffer.concat([buf, chunk as Buffer]) : (chunk as Buffer);
      for (;;) {
        if (entry) {
          if (entry.left > 0) {
            if (!buf.length) break;
            const n = Math.min(entry.left, buf.length);
            const piece = buf.subarray(0, n);
            if (entry.take) await fh.write(piece);
            else if (entry.meta) entry.meta.push(Buffer.from(piece));
            buf = buf.subarray(n);
            entry.left -= n;
            if (entry.left > 0) break;
          }
          if (entry.take) {
            found = true;
            break outer;
          }
          if (buf.length < entry.pad) {
            entry.pad -= buf.length;
            buf = Buffer.alloc(0);
            break;
          }
          buf = buf.subarray(entry.pad);
          if (entry.meta) {
            const body = Buffer.concat(entry.meta).toString("utf8");
            nextName = entry.metaType === "L" ? body.replace(/\0+$/, "") : (/(?:^|\n)\d+ path=([^\n]*)\n/.exec(body)?.[1] ?? nextName);
          }
          entry = null;
        }
        if (buf.length < 512) break;
        const h = buf.subarray(0, 512);
        buf = buf.subarray(512);
        if (h.every((b) => b === 0)) continue;
        const type = String.fromCharCode(h[156]!);
        const size = sizeOf(h);
        const ustar = str(h, 257, 6).startsWith("ustar");
        const prefix = ustar ? str(h, 345, 155) : "";
        const name = norm(nextName ?? (prefix ? `${prefix}/${str(h, 0, 100)}` : str(h, 0, 100)));
        const isMeta = type === "L" || type === "x";
        if (!isMeta) nextName = null;
        entry = { left: size, pad: (512 - (size % 512)) % 512, take: !isMeta && (type === "0" || type === "\0") && name === wanted, meta: isMeta ? [] : null, metaType: type };
        if (entry.take && size === 0) {
          found = true;
          break outer;
        }
      }
    }
  } finally {
    await fh.close();
  }
  if (!found) {
    rmSync(part, { force: true });
    throw new Error(`压缩包里没有 ${wanted}`);
  }
  renameSync(part, dest);
}

async function prepare(): Promise<RuntimeFiles> {
  state = { status: "preparing", step: "查询 Node.js 的最新版本", percent: 0, error: null, version: null };
  const version = await resolveVersion();
  state = { ...state, version };
  const dir = join(runtimeRoot(), version);
  mkdirSync(dir, { recursive: true });

  // 校验值：手工放进来的 SHASUMS256.txt → nodejs.org → 镜像站
  state = { ...state, step: "下载校验文件（SHASUMS256.txt）" };
  const localSums = join(dir, "SHASUMS256.txt");
  const sumsText = existsSync(localSums)
    ? readFileSync(localSums, "utf8")
    : await fromMirrors((base) => fetchText(`${base}/${version}/SHASUMS256.txt`), [OFFICIAL, ...mirrors().filter((m) => m !== OFFICIAL)]);
  if (!existsSync(localSums)) writeFileSync(localSums, sumsText);
  const sums = new Map<string, string>();
  for (const line of sumsText.split("\n")) {
    const m = /^([0-9a-f]{64})\s+(\S+)$/.exec(line.trim());
    if (m) sums.set(m[2]!, m[1]!);
  }

  const total = WANTS.reduce((n, w) => n + w.weight, 0);
  let doneWeight = 0;
  const files: Partial<RuntimeFiles> = { version };
  for (const w of WANTS) {
    const out = join(dir, w.out);
    files[w.key] = out;
    const name = w.sumName(version);
    const expected = sums.get(name);
    if (!expected) throw new Error(`校验文件里没有 ${name}`);
    // Mac 版的 node 是从校验过的压缩包里取出来的，已经取出来了就不用再下载；Windows 的 node.exe 本身就能校验
    if (existsSync(out) && (w.extract || (await sha256File(out)) === expected)) {
      doneWeight += w.weight;
      continue;
    }
    // 要下载的原始文件：Windows 直接是 node.exe，Mac 是 .tar.gz（手工放进来的也认，校验通过就用）
    const base = name.split("/").pop()!;
    const raw = w.extract ? join(dir, base) : out;
    if (!existsSync(raw) || (await sha256File(raw)) !== expected) {
      state = { ...state, step: `下载${w.label}` };
      await fromMirrors(async (mirror) => {
        let got = 0;
        await download(`${mirror}/${version}/${name}`, raw, (n) => {
          got += n;
          state = { ...state, percent: Math.min(99, Math.round(((doneWeight + Math.min(1, got / (w.weight * 1_000_000)) * w.weight) / total) * 100)) };
        });
        if ((await sha256File(raw)) !== expected) {
          rmSync(raw, { force: true });
          throw new Error(`${base} 校验不通过（下载不完整或被篡改）`);
        }
      });
    }
    if (w.extract) {
      state = { ...state, step: `解压${w.label.replace(/（约.*$/, "")}` };
      await extractFromTarGz(raw, w.extract(version), out);
      rmSync(raw, { force: true });
    }
    chmodSync(out, 0o755);
    doneWeight += w.weight;
    state = { ...state, percent: Math.round((doneWeight / total) * 100) };
  }
  writeFileSync(join(dir, "ok.json"), JSON.stringify({ version, preparedAt: new Date().toISOString() }));
  // 只留最新的一个版本
  for (const d of readdirSync(runtimeRoot())) if (d !== version && /^v\d+\./.test(d)) rmSync(join(runtimeRoot(), d), { recursive: true, force: true });
  return files as RuntimeFiles;
}

/** 下载失败时告诉管理员怎么手工放文件 */
export function runtimeHelp(version: string | null): string {
  const v = version ?? "v22.x.y";
  const dir = join(runtimeRoot(), v);
  return (
    `服务器下载不了时，可以在能上网的电脑上下载这几个文件：${OFFICIAL}/${v}/SHASUMS256.txt、${OFFICIAL}/${v}/win-x64/node.exe、` +
    `${OFFICIAL}/${v}/node-${v}-darwin-arm64.tar.gz、${OFFICIAL}/${v}/node-${v}-darwin-x64.tar.gz，放进服务器的 ${dir} 目录后再点下载。` +
    "也可以在 .env 里用 COLLECTOR_NODE_MIRROR 换一个镜像站，或者设置 HTTPS_PROXY 走代理。"
  );
}
