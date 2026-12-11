// 桌面版用到的系统功能：打开网页 / 文件夹、控制窗口、开机自启、出错提示。
// 面向 Windows 和 macOS；Linux 只为开发调试（同样能跑）。
import { execFile, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

const IS_WIN = process.platform === "win32";
const IS_MAC = process.platform === "darwin";

/** 运行一个命令，返回退出码和输出（不抛错） */
export function run(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    execFile(cmd, args, { windowsHide: true, timeout: 15_000, encoding: "utf8", ...opts }, (err, stdout, stderr) => {
      resolve({ code: err ? (typeof err.code === "number" ? err.code : 1) : 0, stdout: String(stdout ?? ""), stderr: String(stderr ?? err?.message ?? "") });
    });
  });
}

/** 启动一个独立的程序（采集器退出也不影响它）；启动失败时调用 onError */
function detached(cmd, args, { onError, verbatim = false } = {}) {
  try {
    const child = spawn(cmd, args, { detached: true, stdio: "ignore", windowsHide: false, windowsVerbatimArguments: verbatim });
    child.on("error", (err) => onError?.(err));
    child.unref();
    return true;
  } catch (err) {
    onError?.(err);
    return false;
  }
}

/** 用默认浏览器打开网址 */
export function openUrl(url) {
  if (IS_WIN) {
    // 和 Node 自己调 cmd 的写法一样：/s 去掉最外层的一对引号，剩下 start "" "网址"。
    // 网址是自己拼的（127.0.0.1、端口、#t=口令），不含引号和 & 之类的特殊字符。
    return detached("cmd.exe", ["/d", "/s", "/c", `"start "" "${url}""`], { verbatim: true });
  }
  return detached(IS_MAC ? "open" : "xdg-open", [url]);
}

/**
 * 打开控制窗口：用 Chrome / Edge 的应用模式（单独的窗口，没有地址栏和标签页，像一个独立的程序），
 * 用单独的浏览器资料目录，不影响平时用的浏览器；没有 Chrome / Edge 时用默认浏览器打开。
 */
export function openAppWindow(url, { browserPath, profileDir }) {
  if (browserPath && existsSync(browserPath)) {
    try {
      mkdirSync(profileDir, { recursive: true });
    } catch {
      /* 建不了目录就让浏览器自己处理 */
    }
    const ok = detached(
      browserPath,
      [`--app=${url}`, `--user-data-dir=${profileDir}`, "--no-first-run", "--no-default-browser-check", "--disable-features=Translate", "--window-size=1120,880"],
      { onError: () => openUrl(url) },
    );
    if (ok) return "app";
  }
  openUrl(url);
  return "browser";
}

/** 在资源管理器 / 访达里打开文件夹 */
export function openFolder(dir) {
  try {
    mkdirSync(dir, { recursive: true });
  } catch {
    /* 已存在或建不了 */
  }
  return detached(IS_WIN ? "explorer.exe" : IS_MAC ? "open" : "xdg-open", [dir]);
}

function appleString(s) {
  return `"${String(s).replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/** 出错提示：Mac 弹对话框（.app 没有命令行窗口）；Windows 打印在「启动采集器」的命令行窗口里（窗口会停住等按键） */
export async function alert(message, title = "舆情采集器") {
  if (IS_MAC) {
    await run("osascript", ["-e", `display dialog ${appleString(message)} with title ${appleString(title)} buttons {"好"} default button 1 with icon caution`], { timeout: 600_000 });
    return;
  }
  console.error(`\n  ${title}：${message}\n`);
}

/** macOS 的「App 转移」：没拖进「应用程序」就直接打开的 App 会被放到一个随机的只读位置运行，开机自启记不住它 */
export function isTranslocated(p) {
  return IS_MAC && /\/AppTranslocation\//.test(p);
}

/** .app 的位置（app 目录在 舆情采集器.app/Contents/Resources/app 里）；不是 .app 返回 null */
export function bundlePath(appRoot) {
  const m = /^(.*\.app)\/Contents\/Resources\/app\/?$/.exec(appRoot);
  return m ? m[1] : null;
}

/* ------------------------------------------------------------------ *
 * 开机自启
 *   Windows：当前用户的「启动」注册表项（HKCU\...\Run），运行 launch.mjs --background（它在后台启动采集器后马上退出，
 *            登录时会闪一下命令行窗口）
 *   macOS：~/Library/LaunchAgents 里的启动项，登录时用 open 打开「舆情采集器.app」（和双击一样，本地网络等权限都记在 App 名下）；
 *          不是从 .app 运行的（开发调试）直接运行 main.mjs --background
 *   Linux：~/.config/autostart 里的 .desktop（开发调试用）
 * cmd = { node, launch, main, app? }：Node 程序、两个脚本的完整路径，Mac 上还有 .app 的位置
 * ------------------------------------------------------------------ */

const RUN_KEY = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";
const RUN_VALUE = "YuqingCollector";
const LABEL = "cn.yuqing.collector";

function xml(s) {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function windowsCommand(cmd) {
  return `"${cmd.node}" "${cmd.launch}" --background`;
}

/** 注册表 Run 项的命令行超过 260 个字符时 Windows 可能不运行 */
export const WINDOWS_RUN_MAX = 250;

export function macPlist(cmd) {
  const args = cmd.app ? ["/usr/bin/open", "-g", cmd.app, "--args", "--background"] : [cmd.node, cmd.main, "--background"];
  const argsXml = args.map((a) => `    <string>${xml(a)}</string>`).join("\n");
  // AssociatedBundleIdentifiers：「系统设置 → 通用 → 登录项」里显示成「舆情采集器」，而不是 open 或 node
  const assoc = cmd.app ? "  <key>AssociatedBundleIdentifiers</key>\n  <array>\n    <string>cn.yuqing.collector</string>\n  </array>\n" : "";
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LABEL}</string>
${assoc}  <key>ProgramArguments</key>
  <array>
${argsXml}
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>ProcessType</key>
  <string>Interactive</string>
</dict>
</plist>
`;
}

function linuxDesktop(cmd) {
  const q = (s) => `"${String(s).replace(/(["`$\\])/g, "\\$1")}"`;
  return `[Desktop Entry]\nType=Application\nName=舆情采集器\nExec=${q(cmd.node)} ${q(cmd.main)} --background\nX-GNOME-Autostart-enabled=true\n`;
}

function autostartFile() {
  if (IS_MAC) return join(homedir(), "Library", "LaunchAgents", `${LABEL}.plist`);
  return join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "autostart", "yuqing-collector.desktop");
}

/**
 * 开机自启的现状：enabled 开了没有；stale = 开着但指向的位置不对了（文件夹挪过），需要重写。
 * Windows 上 reg query 的输出是系统代码页（中文系统 GBK、英文系统 437，中文路径会变成问号），读不准，
 * 所以只看这一项在不在，位置对不对按上次写入的命令（recorded，存在采集器的设置里）判断。
 */
export async function getAutostart(cmd, { recorded = null } = {}) {
  if (IS_WIN) {
    const r = await run("reg", ["query", RUN_KEY, "/v", RUN_VALUE]);
    if (r.code !== 0) return { supported: true, enabled: false, stale: false };
    return { supported: true, enabled: true, stale: recorded !== windowsCommand(cmd) };
  }
  const file = autostartFile();
  if (!existsSync(file)) return { supported: true, enabled: false, stale: false };
  const expected = IS_MAC ? macPlist(cmd) : linuxDesktop(cmd);
  let current = "";
  try {
    current = readFileSync(file, "utf8");
  } catch {
    /* 读不了按需要重写处理 */
  }
  return { supported: true, enabled: true, stale: current !== expected };
}

export async function setAutostart(enabled, cmd, { appRoot = "" } = {}) {
  if (enabled && isTranslocated(appRoot || cmd.main)) {
    throw new Error("请先把「舆情采集器」拖到「应用程序」文件夹，从那里重新打开，再开启开机自动启动");
  }
  if (IS_WIN) {
    const command = windowsCommand(cmd);
    if (enabled) {
      if (command.length > WINDOWS_RUN_MAX) throw new Error("采集器所在的文件夹路径太长，开机自启可能不生效：请把文件夹放到短一点的位置（例如 D:\\舆情采集器）后重新打开，再开启");
      const r = await run("reg", ["add", RUN_KEY, "/v", RUN_VALUE, "/t", "REG_SZ", "/d", command, "/f"]);
      if (r.code !== 0) throw new Error(`没能写入开机启动项：${(r.stderr || r.stdout).trim() || `reg 返回 ${r.code}`}（安全软件拦截时请选择允许）`);
    } else {
      await run("reg", ["delete", RUN_KEY, "/v", RUN_VALUE, "/f"]);
    }
    return getAutostart(cmd, { recorded: enabled ? command : null });
  }
  const file = autostartFile();
  if (enabled) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, IS_MAC ? macPlist(cmd) : linuxDesktop(cmd));
  } else {
    rmSync(file, { force: true });
  }
  return getAutostart(cmd);
}
