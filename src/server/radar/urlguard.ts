/**
 * 自定义信息源 / 外部插件的地址校验（防 SSRF）。
 *
 * 自建站默认信任管理员（可能就是想抓内网的 RSS），公开站默认禁止访问本机、内网与保留地址；
 * 自建站也可以用 RADAR_ALLOW_PRIVATE_URLS=0/1 显式控制。
 * DNS 解析结果在请求前校验一次；采集走 curl 子进程无法逐包钉 IP，残余的 DNS 重绑定风险只对管理员可见的配置存在。
 */
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { config, isPublicSite } from "../config.ts";
import { isPublicAddress } from "../webhook.ts";

export function privateUrlsAllowed(): boolean {
  if (isPublicSite) return false;
  return process.env.RADAR_ALLOW_PRIVATE_URLS === undefined ? true : config.radarAllowPrivateUrls;
}

export async function assertFetchableUrl(raw: string, resolver = lookup): Promise<URL> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("地址无效");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("只支持 http(s) 地址");
  if (url.username || url.password) throw new Error("地址里不能带用户名或密码");
  if (privateUrlsAllowed()) return url;
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) {
    throw new Error("不允许访问本机或内网地址");
  }
  const addresses = isIP(host) ? [{ address: host }] : await resolver(host, { all: true, verbatim: true }).catch(() => []);
  if (!addresses.length) throw new Error("域名解析失败");
  if (addresses.some((a) => !isPublicAddress(a.address))) throw new Error("该地址解析到了本机、内网或保留地址");
  return url;
}
