#!/usr/bin/env node
// 双击「启动采集器」（Windows）或「舆情采集器.app」（Mac）时运行：
//   采集器已经在后台运行 → 打开它的控制窗口；
//   没有运行 → 在后台启动它（main.mjs，启动后自己打开控制窗口），等它启动好就退出。
// --background：开机自启用，只在后台启动，不打开窗口，也不等它启动好。
// 后台进程和这个启动程序分开（启动程序马上退出），Windows 上不会留下命令行窗口，Mac 上再次双击也能重新打开窗口。
import { spawn } from "node:child_process";
import { mkdirSync, openSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { alert } from "./platform.mjs";

const APP_DIR = dirname(fileURLToPath(import.meta.url));
const MAIN = join(APP_DIR, "main.mjs");
const HOME = process.env.YQ_COLLECTOR_HOME || process.env.PROFILE_DIR || join(homedir(), ".yuqing-collector");
const PREFERRED_PORT = Number(process.env.YQ_PANEL_PORT) || 18790;
const background = process.argv.includes("--background");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 正在运行的采集器的端口：先看固定端口，再看 panel.json 里记的（固定端口被别的程序占了时会换） */
async function runningPort() {
  const ports = [PREFERRED_PORT];
  try {
    const info = JSON.parse(readFileSync(join(HOME, "panel.json"), "utf8"));
    if (Number(info?.port) && Number(info.port) !== PREFERRED_PORT) ports.push(Number(info.port));
  } catch {
    /* 没运行过或已退出 */
  }
  for (const p of ports) {
    try {
      const r = await fetch(`http://127.0.0.1:${p}/api/ping`, { signal: AbortSignal.timeout(2000) });
      // 正在退出的（503）不算：那就再启动一个新的
      if (r.ok && (await r.json())?.app === "yuqing-collector") return p;
    } catch {
      /* 这个端口上没有 */
    }
  }
  return null;
}

const port = await runningPort();
if (port) {
  if (!background) await fetch(`http://127.0.0.1:${port}/api/show`, { method: "POST", headers: { "x-yq-launch": "1" }, signal: AbortSignal.timeout(5000) }).catch(() => undefined);
  process.exit(0);
}

// 后台进程的输出（启动早期出错、日志还没开始写的时候）记到 logs/startup.log
let out = "ignore";
try {
  mkdirSync(join(HOME, "logs"), { recursive: true });
  const file = join(HOME, "logs", "startup.log");
  let big = false;
  try {
    big = statSync(file).size > 1_000_000;
  } catch {
    /* 还没有 */
  }
  out = openSync(file, big ? "w" : "a");
} catch {
  /* 记不了就算了 */
}
const child = spawn(process.execPath, [MAIN, ...(background ? ["--background"] : [])], { cwd: APP_DIR, detached: true, stdio: ["ignore", out, out], windowsHide: true });
// 开机自启：启动了就走，不等（Windows 登录时那个命令行窗口一闪就关；出了问题看日志，舆情系统也会报离线）
if (background) {
  child.unref();
  process.exit(0);
}
let exited = false;
child.on("exit", () => {
  exited = true;
});
child.on("error", () => {
  exited = true;
});
child.unref();

const startedAt = Date.now();
while (Date.now() - startedAt < 30_000) {
  await sleep(500);
  if (await runningPort()) process.exit(0);
  if (exited) break;
}
await alert(`采集器没能启动。原因记在日志里（startup.log 和今天的 collector-日期.log），请发给管理员：${join(HOME, "logs")}`);
process.exit(1);
