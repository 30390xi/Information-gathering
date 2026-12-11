/**
 * 「本机采集器」页的接口：登记的采集器（多台）、网络情况（别的电脑连不连得上）、下载 Windows / Mac 安装包。
 */
import type { Hono } from "hono";
import { existsSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { Readable } from "node:stream";
import { createApiKey } from "../auth.ts";
import { config } from "../config.ts";
import { collectorLabel, listCollectors, removeCollector } from "../collect/collectors.ts";
import { isCollectorSource, listSources } from "../collect/sources.ts";
import { ensurePackages, issueDownload, openDownload, PACKAGE_FILENAME, packageState } from "../collector/package.ts";
import { getAlertRules } from "../settings.ts";
import { VERSION } from "../version.ts";
import { COLLECTOR_SITES, type CollectorOverview, type CollectorPackageOs } from "../../shared/types.ts";

/** 采集器连接舆情系统用的地址：补 http://，去掉末尾斜杠和 #/页面、?参数（和采集器里的写法一致） */
export function normalizeServerUrl(v: unknown): string {
  let s = typeof v === "string" ? v.trim() : "";
  if (!s) return "";
  if (!/^https?:\/\//i.test(s)) s = `http://${s}`;
  try {
    const u = new URL(s);
    if (!u.hostname) return "";
    return `${u.protocol}//${u.host}${u.pathname.replace(/\/index\.html?$/i, "").replace(/\/+$/, "")}`;
  } catch {
    return "";
  }
}

/** 这台服务器的局域网 IPv4 地址（跳过本机回环和 169.254 自动分配的） */
function lanAddresses(): string[] {
  const out: string[] = [];
  for (const list of Object.values(networkInterfaces())) {
    for (const a of list ?? []) {
      if (a.family === "IPv4" && !a.internal && !a.address.startsWith("169.254.")) out.push(a.address);
    }
  }
  // 常见的局域网段排前面
  const rank = (ip: string) => (ip.startsWith("192.168.") ? 0 : ip.startsWith("10.") ? 1 : /^172\.(1[6-9]|2\d|3[01])\./.test(ip) ? 2 : 3);
  return [...new Set(out)].sort((a, b) => rank(a) - rank(b));
}

export function collectorOverview(): CollectorOverview {
  const collectors = listCollectors(getAlertRules().collector.minutes);
  const sources = listSources().filter((s) => s.enabled && isCollectorSource(s));
  const enabledSites = COLLECTOR_SITES.filter((site) => sources.some((s) => s.config.site === site));
  const online = collectors.filter((c) => c.online);
  const handles = (site: string) => online.filter((c) => !c.sites || (c.sites as string[]).includes(site));
  const host = config.host.trim();
  return {
    collectors,
    enabledSites,
    overlaps: enabledSites.map((site) => ({ site, names: handles(site).map(collectorLabel) })).filter((o) => o.names.length > 1),
    uncovered: enabledSites.filter((site) => handles(site).length === 0),
    network: {
      host,
      port: config.port,
      lanReachable: !/^(127\.\d+\.\d+\.\d+|localhost|::1)$/i.test(host),
      docker: existsSync("/.dockerenv"),
      lanUrls: lanAddresses().map((ip) => `http://${ip}:${config.port}`),
    },
    runtime: packageState(),
    version: VERSION,
  };
}

const OS_LABEL: Record<CollectorPackageOs, string> = { windows: "Windows", mac: "Mac" };

function bjStamp(d = new Date()): string {
  return new Date(d.getTime() + 8 * 3_600_000).toISOString().slice(5, 16).replace("T", " ");
}

export function registerCollectorRoutes(app: Hono): void {
  app.get("/api/collectors", (c) => c.json(collectorOverview()));

  /** 不用了的采集器（换了电脑、旧版脚本）从列表里移除；它再连上来会重新出现 */
  app.delete("/api/collectors/:id", (c) => (removeCollector(c.req.param("id")) ? c.json({ ok: true }) : c.json({ error: "采集器不存在" }, 404)));

  /**
   * 下载安装包：{ os: "windows" | "mac", serverUrl, withKey }。
   * 第一次要先在服务器上准备运行环境和安装包（几分钟），这时返回 202 和进度，页面轮询 /api/collectors 等它好了再点一次；
   * 准备好了返回一次性的下载链接。withKey 时新建一个只有「推送」权限的密钥写进安装包。
   */
  app.post("/api/collector/packages", async (c) => {
    const b = ((await c.req.json().catch(() => null)) ?? {}) as Record<string, unknown>;
    const os = b.os === "windows" || b.os === "mac" ? b.os : null;
    if (!os) return c.json({ error: "请选择 Windows 版或 Mac 版" }, 400);
    const serverUrl = normalizeServerUrl(b.serverUrl);
    if (!serverUrl) return c.json({ error: "请填写采集器连接舆情系统用的地址，例如 http://192.168.1.10:8788" }, 400);
    if (packageState().status !== "ready") {
      void ensurePackages();
      return c.json({ status: "preparing", runtime: packageState() }, 202);
    }
    let key: { key: string; name: string } | null = null;
    if (b.withKey === true) {
      const k = createApiKey({ name: `本机采集器安装包（${OS_LABEL[os]}，${bjStamp()}）`, scopes: ["ingest"], projectIds: null });
      key = { key: k.key, name: k.view.name };
    }
    const token = issueDownload(os, { serverUrl, ...(key ? { apiKey: key.key, keyName: key.name } : {}) });
    return c.json({ status: "ready", url: `/api/collector/packages/${token}`, filename: PACKAGE_FILENAME[os], keyName: key?.name ?? null });
  });

  app.get("/api/collector/packages/:token", (c) => {
    const d = openDownload(c.req.param("token"));
    if (!d) return c.json({ error: "下载链接已失效（10 分钟内有效、只能用一次），请回到「本机采集器」页重新点下载" }, 404);
    const name = PACKAGE_FILENAME[d.os];
    return new Response(Readable.toWeb(d.stream) as ReadableStream, {
      headers: {
        "content-type": "application/zip",
        "content-length": String(d.size),
        "content-disposition": `attachment; filename="yuqing-collector-${d.os}.zip"; filename*=UTF-8''${encodeURIComponent(name)}`,
        "cache-control": "no-store",
      },
    });
  });
}
