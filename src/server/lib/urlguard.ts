/**
 * 自定义信息源地址校验（防止把采集器当跳板访问内网）。
 * 内部系统默认允许内网地址（便于接内网接口），可用 ALLOW_PRIVATE_URLS=false 关闭。
 */
import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import { config } from "../config.ts";

const blocked = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
  ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15],
  ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 3],
] as const) blocked.addSubnet(network, prefix, "ipv4");
const globalV6 = new BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");
for (const [network, prefix] of [["2001::", 32], ["2001:db8::", 32], ["2002::", 16]] as const) blocked.addSubnet(network, prefix, "ipv6");

export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !blocked.check(address, "ipv4");
  if (family === 6) return globalV6.check(address, "ipv6") && !blocked.check(address, "ipv6");
  return false;
}

export async function assertFetchableUrl(raw: string, allowPrivate = config.allowPrivateUrls, resolver = lookup): Promise<URL> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("地址无效");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("只支持 http(s) 地址");
  if (url.username || url.password) throw new Error("地址里不能带用户名或密码");
  if (allowPrivate) return url;
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) {
    throw new Error("不允许访问本机或内网地址");
  }
  const addresses = isIP(host) ? [{ address: host }] : await resolver(host, { all: true, verbatim: true }).catch(() => []);
  if (!addresses.length) throw new Error("域名解析失败");
  if (addresses.some((a) => !isPublicAddress(a.address))) throw new Error("该地址解析到了本机、内网或保留地址");
  return url;
}
