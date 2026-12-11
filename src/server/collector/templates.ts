/**
 * 本机采集器安装包里的启动文件和说明：Windows 的「启动采集器.cmd」、Mac 的 .app（Info.plist + 启动脚本）、使用说明。
 */

export const APP_NAME = "舆情采集器";

/**
 * Windows 的命令行按系统代码页（简体中文是 GBK）读 .cmd，UTF-8 的中文会乱码，所以正文只用英文，
 * 唯一一句中文提示预先转成 GBK 字节（「请先把压缩包「全部解压」到一个文件夹，再双击文件夹里的「启动采集器」。」）。
 * 行尾必须是 CRLF：只有 LF 的批处理文件里 goto 和标签会出错。
 */
const GBK_EXTRACT_FIRST = Buffer.from(
  "c7ebcfc8b0d1d1b9cbf5b0fca1b8c8abb2bfbde2d1b9a1b9b5bdd2bbb8f6cec4bcfebcd0a3acd4d9cbabbbf7cec4bcfebcd0c0efb5c4a1b8c6f4b6afb2c9bcafc6f7a1b9a1a3",
  "hex",
);
/** 「舆情采集器没能启动，请看上面的提示。」 */
const GBK_START_FAILED = Buffer.from("d3dfc7e9b2c9bcafc6f7c3bbc4dcc6f4b6afa3acc7ebbfb4c9cfc3e6b5c4cce1cabea1a3", "hex");
/** 「请把整个文件夹复制到这台电脑的本地磁盘（例如 D:\舆情采集器）再运行，不要放在网络共享文件夹里。」 */
const GBK_NO_UNC = Buffer.from(
  "c7ebb0d1d5fbb8f6cec4bcfebcd0b8b4d6c6b5bdd5e2cca8b5e7c4d4b5c4b1beb5d8b4c5c5cca3a8c0fdc8e720443a5cd3dfc7e9b2c9bcafc6f7a3a9d4d9d4cbd0d0a3acb2bbd2aab7c5d4dacdf8c2e7b9b2cfedcec4bcfebcd0c0efa1a3",
  "hex",
);

export function windowsCmd(): Buffer {
  const a = (s: string) => Buffer.from(s, "ascii");
  const lines: Buffer[] = [
    a("@echo off"),
    a("rem Yuqing collector for Windows: double-click to start. Keep this folder in place."),
    // 网络共享文件夹（\\server\share）cd 不进去，后台进程也不该从那里运行
    a('set "HERE=%~dp0"'),
    a('if "%HERE:~0,2%"=="\\\\" goto unc'),
    a('cd /d "%HERE%"'),
    a('if not exist "runtime\\node.exe" goto broken'),
    a('if not exist "app\\scripts\\collector-app\\launch.mjs" goto broken'),
    a('"runtime\\node.exe" "app\\scripts\\collector-app\\launch.mjs" %*'),
    // 崩溃时的退出码是负数，if errorlevel 1 看不出来
    a('if not "%errorlevel%"=="0" goto failed'),
    a("exit /b 0"),
    a(":unc"),
    a("echo."),
    Buffer.concat([a("echo   "), GBK_NO_UNC]),
    a("echo   Please copy this folder to a local disk (for example D:\\Collector) and run it there."),
    a("echo."),
    a("pause"),
    a("exit /b 1"),
    a(":failed"),
    a("echo."),
    Buffer.concat([a("echo   "), GBK_START_FAILED]),
    a("echo   The collector did not start. See the message above."),
    a("pause"),
    a("exit /b 1"),
    a(":broken"),
    a("echo."),
    Buffer.concat([a("echo   "), GBK_EXTRACT_FIRST]),
    a("echo   Please extract the whole zip file to a folder first, then run this file again."),
    a("echo."),
    a("pause"),
    a("exit /b 1"),
    a(""),
  ];
  const out: Buffer[] = [];
  lines.forEach((l, i) => out.push(l, a(i < lines.length - 1 ? "\r\n" : "")));
  return Buffer.concat(out);
}

/** Mac 的 .app 的启动脚本（Contents/MacOS/collector）：按芯片选 node，去掉隔离标记，交给 launch.mjs */
export function macLauncher(): string {
  return `#!/bin/sh
# 舆情采集器（macOS）：在后台启动采集器，并打开控制窗口；采集器已经在运行时只打开窗口。
CONTENTS="$(cd "$(dirname "$0")/.." && pwd -P)"
RES="$CONTENTS/Resources"
# 按芯片选 node：看硬件（hw.optional.arm64），不看 uname -m——这个脚本万一被系统放在 Rosetta 下运行，uname 会说 x86_64
if [ "$(/usr/sbin/sysctl -n hw.optional.arm64 2>/dev/null)" = "1" ]; then NODE="$RES/runtime/node-arm64"; else NODE="$RES/runtime/node-x64"; fi
# 第一次在「隐私与安全性」里点过「仍要打开」后，去掉「从网上下载」的隔离标记，之后 node 和开机自启都不会再被拦
/usr/bin/xattr -dr com.apple.quarantine "$CONTENTS/.." >/dev/null 2>&1
/bin/chmod +x "$RES/runtime/node-arm64" "$RES/runtime/node-x64" >/dev/null 2>&1
if [ ! -x "$NODE" ]; then
  /usr/bin/osascript -e 'display dialog "舆情采集器不完整，请重新下载、解压后再打开。" with title "舆情采集器" buttons {"好"} default button 1 with icon stop' >/dev/null 2>&1
  exit 1
fi
exec "$NODE" "$RES/app/scripts/collector-app/launch.mjs" "$@"
`;
}

function xml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * LSUIElement：启动脚本一闪就退出（采集器在后台运行），不在程序坞里留图标。
 * LSArchitecturePriority 把 arm64 排在前面：只有脚本的 App，系统默认会放在 Rosetta 下运行（没装 Rosetta 的 M 系列 Mac 会先要求安装），
 * 这是 Apple 文档（Building a universal macOS binary）给的办法。
 */
export function infoPlist(version: string, withIcon: boolean): string {
  const v = /^\d+(\.\d+){0,2}$/.test(version) ? version : "1.0.0";
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>zh_CN</string>
  <key>CFBundleDisplayName</key>
  <string>${xml(APP_NAME)}</string>
  <key>CFBundleExecutable</key>
  <string>collector</string>
${withIcon ? "  <key>CFBundleIconFile</key>\n  <string>AppIcon</string>\n" : ""}  <key>CFBundleIdentifier</key>
  <string>cn.yuqing.collector</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>${xml(APP_NAME)}</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>${v}</string>
  <key>CFBundleVersion</key>
  <string>${v}</string>
  <key>LSArchitecturePriority</key>
  <array>
    <string>arm64</string>
    <string>x86_64</string>
  </array>
  <key>LSMinimumSystemVersion</key>
  <string>11.0</string>
  <key>LSUIElement</key>
  <true/>
  <key>NSHighResolutionCapable</key>
  <true/>
  <key>NSLocalNetworkUsageDescription</key>
  <string>舆情采集器要连接局域网里的舆情系统，把采集到的内容推送过去。</string>
</dict>
</plist>
`;
}

/** 使用说明.txt：带 BOM 的 UTF-8（老版本记事本也认），Windows 版用 CRLF */
export function readme(os: "windows" | "mac", version: string): Buffer {
  const win = `舆情采集器（Windows 版） ${version}

在一台常开的电脑上采集抖音、小红书、黑猫投诉、携程点评，推送回舆情系统。

1. 把整个压缩包解压到一个固定的文件夹（例如 D:\\舆情采集器）。不要在压缩包里直接双击运行。
2. 双击「启动采集器」。
   第一次运行时 Windows 可能提示「Windows 已保护你的电脑」：点「更多信息」→「仍要运行」。
   安全软件提示时请选择允许（采集器会打开浏览器、写开机启动项）。
3. 弹出「舆情采集器」窗口后：
   - 确认舆情系统地址和接入密钥（从舆情系统下载的安装包已经填好），点「测试连接」；
   - 在「采集平台」里逐个点「登录」，用手机扫码登录抖音、小红书、黑猫投诉（微博账号），只需一次；
   - 勾选「开机自动启动」。
4. 关掉窗口不影响采集，采集器在后台继续运行。
   再次打开窗口：再双击「启动采集器」。要停止采集：点窗口右上角的「退出采集器」。

开启开机自动启动后，登录 Windows 时会闪一下黑色的命令行窗口，是采集器在后台启动，属于正常现象。
请放在本机磁盘上运行，不要放在网络共享文件夹里。
需要这台电脑装有 Chrome 或 Edge 浏览器（Windows 10、11 自带 Edge），Windows 10 及以上。
舆情系统在另一台电脑上时，那台电脑要允许局域网访问（舆情系统「本机采集器」页有说明）。
登录状态、设置和日志保存在 C:\\Users\\你的用户名\\.yuqing-collector。
升级：在窗口里退出采集器，下载新的安装包，解压覆盖原来的文件夹，再双击「启动采集器」；登录状态和设置都会保留。
`;
  const mac = `舆情采集器（Mac 版） ${version}

在一台常开的 Mac 上采集抖音、小红书、黑猫投诉、携程点评，推送回舆情系统。Apple 芯片（M1–M4）和 Intel 芯片都能用。

1. 把「舆情采集器.app」拖到「应用程序」文件夹。
2. 第一次打开：双击「舆情采集器」，macOS 会提示无法验证开发者（这个应用没有在苹果公司签名）——
   macOS 15 及以后：点「完成」，打开「系统设置 → 隐私与安全性」，在下面找到「已阻止“舆情采集器”」，点「仍要打开」，输入开机密码确认；
   macOS 14 及以前：在「应用程序」里按住 Control 键点「舆情采集器」，选「打开」，再点「打开」。
   之后就可以直接双击打开了。也可以在「终端」里运行一次：
   xattr -dr com.apple.quarantine /Applications/舆情采集器.app
3. 弹出「舆情采集器」窗口后：
   - 确认舆情系统地址和接入密钥（从舆情系统下载的安装包已经填好），点「测试连接」；
   - 在「采集平台」里逐个点「登录」，用手机扫码登录抖音、小红书、黑猫投诉（微博账号），只需一次；
   - 勾选「开机自动启动」。
4. 关掉窗口不影响采集，采集器在后台继续运行。
   再次打开窗口：再双击「舆情采集器」。要停止采集：点窗口右上角的「退出采集器」。

第一次连接局域网里的舆情系统时，macOS 15 及以后会问「允许“舆情采集器”查找并连接本地网络上的设备」，请点「允许」；
不小心点了不允许：到「系统设置 → 隐私与安全性 → 本地网络」里打开「舆情采集器」。
如果打开时提示要安装 Rosetta，点「安装」即可（只需一次）。
需要这台 Mac 装有 Chrome（或 Edge）浏览器，macOS 11 及以上。
舆情系统在另一台电脑上时，那台电脑要允许局域网访问（舆情系统「本机采集器」页有说明）。
登录状态、设置和日志保存在个人文件夹的 .yuqing-collector 里（隐藏文件夹，在访达里按 Command+Shift+. 显示）。
升级：在窗口里退出采集器，下载新的安装包，用新的「舆情采集器.app」替换「应用程序」里的旧版；登录状态和设置都会保留。
`;
  const text = os === "windows" ? win.replace(/\n/g, "\r\n") : mac;
  return Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(text, "utf8")]);
}
