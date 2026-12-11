import { useEffect, useMemo, useRef, useState } from "react";
import { Apple, CircleCheck, CircleX, Copy, Download, Info, Monitor, Pause, Play, TriangleAlert } from "lucide-react";
import type { CollectorOverview, CollectorPackageOs, CollectorView } from "../../../shared/types.ts";
import { COLLECTOR_SITE_LABEL } from "../../../shared/types.ts";
import { api } from "../lib/api.ts";
import { useApi } from "../lib/hooks.ts";
import { fmtAgo } from "../lib/format.ts";
import { Button, Dialog, ErrorNote, Field, Panel, Spinner, cx, useToast } from "../ui.tsx";

const SITE_NAME: Record<string, string> = COLLECTOR_SITE_LABEL;
const OS_TEXT: Record<string, string> = { windows: "Windows", mac: "macOS", linux: "Linux" };

/** 页面现在的地址（后台放在反向代理的子路径下时带上路径） */
function hereUrl(): string {
  return `${window.location.origin}${window.location.pathname.replace(/\/index\.html?$/i, "").replace(/\/+$/, "")}`;
}

function isLocalHost(url: string): boolean {
  try {
    return /^(localhost|127\.\d+\.\d+\.\d+|\[::1\])$/i.test(new URL(url).hostname);
  } catch {
    return false;
  }
}

/** 「2.10.0」比「2.9.3」新 */
function older(a: string, b: string): boolean {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  if (pa.some(Number.isNaN) || pb.some(Number.isNaN)) return false;
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) < (pb[i] ?? 0);
  return false;
}

/** 「本机采集器」页：下载 Windows / Mac 安装包、已连接的采集器（多台）、让别的电脑连得上 */
export function CollectorSection() {
  const { data, error, reload, setData } = useApi<CollectorOverview>("/api/collectors", { refreshMs: 15_000 });
  if (!data) return error ? <ErrorNote message={error} onRetry={() => void reload()} /> : <Spinner />;
  return (
    <div className="space-y-5">
      <DownloadPanel data={data} onState={setData} reload={reload} />
      <CollectorsPanel data={data} reload={reload} />
      <NetworkPanel data={data} />
      <CliPanel />
    </div>
  );
}

function DownloadPanel({ data, onState, reload }: { data: CollectorOverview; onState: (v: CollectorOverview) => void; reload: () => Promise<void> }) {
  const toast = useToast();
  const suggested = useMemo(() => {
    const here = hereUrl();
    return isLocalHost(here) && data.network.lanReachable && data.network.lanUrls[0] ? data.network.lanUrls[0] : here;
  }, [data.network]);
  const [serverUrl, setServerUrl] = useState(suggested);
  const [withKey, setWithKey] = useState(true);
  const [pending, setPending] = useState<CollectorPackageOs | null>(null);
  const [lastKey, setLastKey] = useState<string | null>(null);
  // 同步记下「要下载哪个」和「请求是不是正在发」：轮询和按钮不会重复下载（每次下载可能新建一个密钥）
  const wantRef = useRef<CollectorPackageOs | null>(null);
  const busyRef = useRef(false);
  const rt = data.runtime;

  const stop = () => {
    wantRef.current = null;
    setPending(null);
  };

  const attempt = async () => {
    const os = wantRef.current;
    if (!os || busyRef.current) return;
    busyRef.current = true;
    try {
      const r = await api.post<{ status: string; url?: string; keyName?: string | null; runtime?: CollectorOverview["runtime"] }>("/api/collector/packages", { os, serverUrl, withKey });
      if (r.status === "ready" && r.url) {
        stop();
        setLastKey(r.keyName ?? null);
        window.location.assign(r.url);
        toast(r.keyName ? `开始下载。安装包里带了新建的密钥「${r.keyName}」` : "开始下载");
        void reload();
        return;
      }
      if (r.runtime) onState({ ...data, runtime: r.runtime });
    } catch (err) {
      stop();
      toast(err instanceof Error ? err.message : String(err), "error");
    } finally {
      busyRef.current = false;
    }
  };

  const download = (os: CollectorPackageOs) => {
    if (wantRef.current) return;
    wantRef.current = os;
    setPending(os);
    void attempt();
  };

  // 第一次下载要先在服务器上准备安装包：每 2 秒看一次进度，好了自动接着下载
  useEffect(() => {
    if (!pending) return;
    let gone = false;
    const timer = setInterval(async () => {
      if (!wantRef.current || busyRef.current) return;
      try {
        const v = await api.get<CollectorOverview>("/api/collectors");
        if (gone || !wantRef.current) return;
        onState(v);
        if (v.runtime.status === "ready") void attempt();
        else if (v.runtime.status === "failed") stop();
      } catch {
        /* 下次再看 */
      }
    }, 2000);
    return () => {
      gone = true;
      clearInterval(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pending]);

  const localOnly = isLocalHost(serverUrl);
  return (
    <Panel title="下载采集器">
      <p className="mb-4 text-[14px] text-ink-2">
        抖音、小红书、黑猫投诉要登录，携程有滑块验证，服务器直接请求拿不到数据。在一台常开的电脑上装好采集器：用那台电脑上的 Chrome（或 Edge）扫码登录后，按项目搜索词采集（携程按项目里填的景点页读点评），再推送回这里。几个平台同时采集，同一个平台保持低频。
      </p>
      <div className="grid gap-4 sm:grid-cols-[1fr_auto] sm:items-end">
        <Field
          label="采集器连接舆情系统用的地址"
          hint={
            localOnly
              ? "这是本机地址，只有装在这台服务器上的采集器能用；装在别的电脑上，请改成下面「让别的电脑连得上」里的局域网地址"
              : "安装包里预先填好这个地址；装好后也可以在采集器窗口里改"
          }
        >
          <input className="field font-mono" value={serverUrl} onChange={(e) => setServerUrl(e.target.value)} spellCheck={false} />
        </Field>
        <label className="flex items-center gap-2 pb-2 text-[14px]">
          <input type="checkbox" className="size-4 accent-[var(--c-btn)]" checked={withKey} onChange={(e) => setWithKey(e.target.checked)} />
          安装包里带上接入密钥
        </label>
      </div>
      <p className="mt-1 text-[13px] text-ink-3">
        {withKey ? "每次下载新建一个只能推送数据的密钥写进安装包，解压双击就能用；不用了可以在「开放接口」里停用。安装包请只发给负责采集的同事。" : "不带密钥：装好后在采集器窗口里填「开放接口」里勾选了「推送」权限的密钥。"}
      </p>

      <div className="mt-4 flex flex-wrap gap-3">
        <Button variant="primary" icon={<Monitor className="size-4" aria-hidden />} busy={pending === "windows"} disabled={Boolean(pending) || !serverUrl.trim()} onClick={() => download("windows")}>
          下载 Windows 版
        </Button>
        <Button variant="primary" icon={<Apple className="size-4" aria-hidden />} busy={pending === "mac"} disabled={Boolean(pending) || !serverUrl.trim()} onClick={() => download("mac")}>
          下载 Mac 版
        </Button>
        <span className="self-center text-[13px] text-ink-3">Windows 版约 40 MB；Mac 版约 90 MB，Apple 芯片和 Intel 芯片都能用。都自带运行环境，不用装 Node.js。</span>
      </div>

      {rt.status === "preparing" && (
        <div className="mt-4 rounded-md border border-line bg-sunken p-3 text-[13px]" role="status">
          <div className="flex items-center justify-between gap-3">
            <span>第一次下载要先在服务器上准备安装包（下载并校验约 190 MB 的 Node.js 运行环境），几分钟后自动开始下载：{rt.step ?? "准备中"}</span>
            {rt.percent !== null && <span className="tabular-nums">{rt.percent}%</span>}
          </div>
          <div className="mt-2 h-1.5 overflow-hidden rounded bg-line">
            <div className="h-full bg-btn transition-[width]" style={{ width: `${rt.percent ?? 5}%` }} />
          </div>
        </div>
      )}
      {rt.status === "failed" && (
        <div className="mt-4 flex items-start gap-2 rounded-md bg-high/10 p-3 text-[13px] text-high" role="alert">
          <CircleX className="mt-0.5 size-4 shrink-0" aria-hidden />
          <span>准备安装包失败：{rt.error}</span>
        </div>
      )}
      {lastKey && (
        <p className="mt-3 flex items-center gap-1.5 text-[13px] text-ink-2">
          <CircleCheck className="size-4 text-ok" aria-hidden />
          安装包里带的是密钥「{lastKey}」。
        </p>
      )}

      <details className="mt-4 text-[13px] text-ink-2">
        <summary className="cursor-pointer select-none font-medium text-ink">怎么安装（第一次打开时系统会提示）</summary>
        <ul className="mt-2 list-disc space-y-1.5 pl-5">
          <li>
            <strong>Windows</strong>：把压缩包全部解压到一个固定的文件夹，双击「启动采集器」。提示「Windows 已保护你的电脑」时点「更多信息」→「仍要运行」；安全软件提示时选择允许。
          </li>
          <li>
            <strong>Mac</strong>：把「舆情采集器.app」拖到「应用程序」，第一次双击会提示无法验证开发者（没有在苹果公司签名）：macOS 15 及以后到「系统设置 → 隐私与安全性」里点「仍要打开」；macOS 14 及以前按住 Control 键点应用，选「打开」。第一次连接舆情系统时问「允许查找并连接本地网络上的设备」，请点「允许」。
          </li>
          <li>弹出「舆情采集器」窗口后：点「测试连接」，在「采集平台」里逐个点「登录」扫码（只需一次），勾选「开机自动启动」。关掉窗口不影响采集。</li>
          <li>那台电脑要装有 Chrome 或 Edge 浏览器（Windows 10、11 自带 Edge）。登录状态只保存在那台电脑上。</li>
          <li>升级：采集器窗口里点「退出采集器」，下载新的安装包覆盖原来的（Mac 替换「应用程序」里的旧版），登录状态和设置都会保留。</li>
        </ul>
      </details>
    </Panel>
  );
}

function siteChips(c: CollectorView, enabled: string[]) {
  const sites = (c.sites ?? enabled).filter((s) => enabled.includes(s));
  if (!sites.length) return <span className="text-ink-3">没有负责的平台</span>;
  return sites.map((s) => {
    const st = c.siteStatus[s];
    const bad = st && !st.ok;
    return (
      <span
        key={s}
        className={cx("inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[12px]", bad ? "border-transparent bg-high/10 text-high" : "border-line text-ink-2")}
        title={st ? `${st.ok ? "正常" : st.error ?? "采集受阻"}（${fmtAgo(st.at)}）` : "还没有采集过"}
      >
        {bad ? <CircleX className="size-3" aria-hidden /> : st ? <CircleCheck className="size-3 text-ok" aria-hidden /> : null}
        {SITE_NAME[s] ?? s}
        {bad && `：${st.error ?? "采集受阻"}`}
      </span>
    );
  });
}

function CollectorsPanel({ data, reload }: { data: CollectorOverview; reload: () => Promise<void> }) {
  const toast = useToast();
  const [toRemove, setToRemove] = useState<CollectorView | null>(null);
  const remove = async (c: CollectorView) => {
    try {
      await api.del(`/api/collectors/${encodeURIComponent(c.id)}`);
      toast("已移除");
      setToRemove(null);
      void reload();
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), "error");
    }
  };
  const label = (c: CollectorView) => (c.legacy ? "旧版采集器" : c.name || "未命名的采集器");
  return (
    <Panel title="已连接的采集器">
      {data.uncovered.length > 0 && (
        <p className="mb-3 flex items-start gap-1.5 text-[13px] text-high">
          <TriangleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
          {data.uncovered.map((s) => SITE_NAME[s] ?? s).join("、")}现在没有在线的采集器负责，这些平台的舆情暂停更新。{data.collectors.length ? "请检查采集器是否在运行、有没有勾选这些平台。" : "请下载采集器，装在一台常开的电脑上。"}
        </p>
      )}
      {data.overlaps.map((o) => (
        <p key={o.site} className="mb-3 flex items-start gap-1.5 text-[13px] text-ink-2">
          <Info className="mt-0.5 size-4 shrink-0 text-ink-3" aria-hidden />
          {SITE_NAME[o.site] ?? o.site}同时由 {o.names.join("、")} 采集，会重复采集、也更容易触发平台验证：建议在其中一台的采集器窗口里取消勾选{SITE_NAME[o.site] ?? o.site}。
        </p>
      ))}
      {data.collectors.length === 0 ? (
        <p className="text-[14px] text-ink-3">还没有采集器连接过。下载安装包，装在一台常开的电脑上运行。</p>
      ) : (
        <ul className="divide-y divide-line">
          {data.collectors.map((c) => (
            <li key={c.id} className="flex flex-wrap items-start gap-x-4 gap-y-2 py-3">
              <div className="min-w-[200px] flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-semibold">{label(c)}</span>
                  {c.os && <span className="text-[12px] text-ink-3">{OS_TEXT[c.os] ?? c.os}</span>}
                  <span className={cx("inline-flex items-center gap-1 text-[12px] font-medium", c.online ? "text-ok" : "text-high")}>
                    {c.online ? <CircleCheck className="size-3.5" aria-hidden /> : <CircleX className="size-3.5" aria-hidden />}
                    {c.online ? "在线" : "离线"}
                  </span>
                  {c.online && c.running && <span className="inline-flex items-center gap-1 text-[12px] text-btn"><Play className="size-3" aria-hidden />采集中</span>}
                  {c.online && c.paused && !c.running && <span className="inline-flex items-center gap-1 text-[12px] text-mid"><Pause className="size-3" aria-hidden />已暂停定时采集</span>}
                </div>
                <div className="mt-0.5 text-[13px] text-ink-3">
                  最近联系 {fmtAgo(c.lastSeenAt)}
                  {c.ip && ` · ${c.ip}`}
                  {c.version && ` · 版本 ${c.version}`}
                  {c.keyName && ` · 密钥「${c.keyName}」`}
                  {c.online && !c.running && c.nextRunAt && !c.paused && ` · 下一轮 ${fmtAgo(c.nextRunAt)}`}
                </div>
                {!c.online && (
                  <div className="mt-1 text-[13px] text-high">超过 {c.offlineAfterMinutes >= 120 ? `${Math.round(c.offlineAfterMinutes / 60)} 小时` : `${c.offlineAfterMinutes} 分钟`}没有联系：请检查那台电脑是否开机、采集器是否在运行。</div>
                )}
                {(c.legacy || (c.version && older(c.version, data.version))) && (
                  <div className="mt-1 text-[13px] text-ink-2">
                    {c.legacy ? "这是旧版采集器脚本：" : `采集器版本比舆情系统（${data.version}）旧：`}建议在上面下载新版安装包替换（登录状态会保留）。
                  </div>
                )}
                <div className="mt-2 flex flex-wrap gap-1.5">{siteChips(c, data.enabledSites)}</div>
              </div>
              <Button variant="ghost" size="sm" onClick={() => setToRemove(c)}>
                移除
              </Button>
            </li>
          ))}
        </ul>
      )}
      <Dialog
        open={toRemove !== null}
        onClose={() => setToRemove(null)}
        title={`移除「${toRemove ? label(toRemove) : ""}」？`}
        footer={
          <>
            <Button variant="ghost" onClick={() => setToRemove(null)}>
              取消
            </Button>
            <Button variant="danger" onClick={() => toRemove && void remove(toRemove)}>
              移除
            </Button>
          </>
        }
      >
        <p className="text-[14px] text-ink-2">只是从这个列表里去掉（换了电脑、不再用的采集器），它的离线预警也随之关闭。那台电脑上的采集器如果还在运行，下次联系时会重新出现。</p>
      </Dialog>
    </Panel>
  );
}

function CopyLine({ text }: { text: string }) {
  const toast = useToast();
  return (
    <span className="inline-flex items-center gap-1">
      <code className="rounded bg-sunken px-1.5 py-0.5 font-mono text-[13px]">{text}</code>
      <button
        type="button"
        className="rounded p-1 text-ink-3 hover:bg-sunken hover:text-ink"
        aria-label={`复制 ${text}`}
        onClick={() => void navigator.clipboard?.writeText(text).then(() => toast("已复制"), () => toast("复制失败，请手动选中复制", "error"))}
      >
        <Copy className="size-3.5" aria-hidden />
      </button>
    </span>
  );
}

function NetworkPanel({ data }: { data: CollectorOverview }) {
  const n = data.network;
  return (
    <Panel title="让别的电脑连得上">
      <div className="space-y-3 text-[14px]">
        {!n.lanReachable ? (
          <div className="flex items-start gap-2 rounded-md bg-high/10 p-3 text-high">
            <TriangleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
            <div>
              舆情系统现在只允许本机访问（HOST={n.host}），装在别的电脑上的采集器连不上。在舆情系统的 <code className="font-mono">.env</code> 里加上
              <code className="mx-1 rounded bg-panel px-1 font-mono">HOST=0.0.0.0</code>
              ，并设置管理后台密码 <code className="mx-1 rounded bg-panel px-1 font-mono">ADMIN_PASSWORD=…</code>，重启舆情系统后再试。
            </div>
          </div>
        ) : n.docker ? (
          <p className="flex items-start gap-2 text-ink-2">
            <Info className="mt-0.5 size-4 shrink-0 text-ink-3" aria-hidden />
            舆情系统在 Docker 里运行：docker-compose 默认只对本机开放端口，让别的电脑连接要在 .env 里设置 BIND_ADDRESS=0.0.0.0（并设置 ADMIN_PASSWORD），再运行 docker compose up -d。采集器填宿主机的局域网地址和映射的端口。
          </p>
        ) : (
          <p className="flex items-start gap-2 text-ink-2">
            <CircleCheck className="mt-0.5 size-4 shrink-0 text-ok" aria-hidden />
            舆情系统允许局域网访问（HOST={n.host}，端口 {n.port}）。
          </p>
        )}
        {!n.docker && n.lanUrls.length > 0 && (
          <div>
            <div className="mb-1 text-ink-2">别的电脑上的采集器填这个地址（舆情系统这台电脑的局域网地址）：</div>
            <div className="flex flex-wrap gap-x-4 gap-y-1">
              {n.lanUrls.map((u) => (
                <CopyLine key={u} text={u} />
              ))}
            </div>
          </div>
        )}
        <p className="text-[13px] text-ink-3">
          还连不上时：确认两台电脑在同一个网络里，并在舆情系统这台电脑的防火墙（Windows 防火墙、云服务器的安全组）里放行 {n.port} 端口。在采集器窗口里点「测试连接」会告诉你具体是哪一步不通。
        </p>
      </div>
    </Panel>
  );
}

function CliPanel() {
  const origin = hereUrl();
  return (
    <Panel>
      <details className="text-[14px]">
        <summary className="cursor-pointer select-none font-medium">
          <Download className="mr-1.5 inline size-4 align-[-3px] text-ink-3" aria-hidden />
          命令行方式（不用安装包、Linux 电脑）
        </summary>
        <ol className="mt-3 list-decimal space-y-3 pl-5 leading-relaxed text-ink-2">
          <li>在「开放接口」新建一个密钥，权限勾选「推送」。</li>
          <li>
            在那台电脑上安装 Node.js 22 以上和 Chrome，下载本项目代码，在项目目录运行 <code className="rounded bg-sunken px-1">npm i playwright-core</code>。
          </li>
          <li>
            扫码登录（只需一次，每个平台的登录状态分开保存在那台电脑上）：
            <Code text="node scripts/local-collector.mjs login douyin" />
            <Code text="node scripts/local-collector.mjs login xhs" />
            <Code text="node scripts/local-collector.mjs login heimao" />
            黑猫投诉用微博账号扫码登录；携程不登录也能看点评，遇到滑块验证时运行 <code className="mx-1 rounded bg-sunken px-1">login ctrip</code> 手动拖一下。
          </li>
          <li>
            启动采集（建议设为开机自启）：
            <Code text={`SERVER_URL=${origin} API_KEY=yq_... node scripts/local-collector.mjs serve`} />
            Windows 用 <code className="rounded bg-sunken px-1">set SERVER_URL=...</code> 分行设置后再运行。几台电脑分工时用 <code className="rounded bg-sunken px-1">SITES=douyin,xhs</code> 指定这台负责的平台，
            <code className="mx-1 rounded bg-sunken px-1">PARALLEL=1</code>
            让平台一个接一个采集。
          </li>
        </ol>
        <p className="mt-3 text-[13px] text-ink-3">请遵守各平台的用户协议，保持低频；采集量大或要求稳定时，建议改用采购的数据接口（「信息源 → 自定义搜索接口」或开放接口推送）。</p>
      </details>
    </Panel>
  );
}

function Code({ text }: { text: string }) {
  return <code className="my-1.5 block rounded-md border border-line bg-sunken px-3 py-1.5 font-mono text-[13px] break-all">{text}</code>;
}
