/**
 * 官方媒体库：识别一条内容是哪家官方媒体发布的（专报「发布媒体」一栏、按媒体统计、重磅稿件判断）。
 *
 * 识别依据（按优先级）：
 *   1. 原文链接的域名：官网、客户端、数字报（people.com.cn、news.cn、cctv.com……）；
 *   2. 作者 / 账号名或来源名称等于媒体的某个名称（「人民日报」「央视新闻」）；
 *   3. 作者 / 账号名以媒体名称开头（「新华社中国网事」「人民日报海外版」），名称至少 3 个字才这样认。
 * 媒体库可以在「西藏专项设置 → 官方媒体」里增删改；微博账号填上 uid 后可以按账号补采历史发文。
 */
import { domainMatches, hostOf, normText } from "../lib/text.ts";
import type { MediaAccount, MediaEntry, MediaLevel } from "../../shared/types.ts";

const m = (name: string, level: MediaLevel, aliases: string[], domains: string[] = [], accounts: MediaAccount[] = []): MediaEntry => ({ name, level, aliases, domains, accounts, enabled: true });

/** 默认媒体库：需求点名的六家放在最前面，其后是常见的中央媒体、区内媒体和政务新媒体 */
export const DEFAULT_MEDIA: MediaEntry[] = [
  m(
    "新华社",
    "central",
    ["新华社", "新华网", "新华视点", "新华每日电讯", "新华社客户端", "新华社西藏分社", "新华社新媒体", "新华国际", "新华全媒头条", "新华社记者"],
    ["news.cn", "xinhuanet.com", "xinhuanet.cn", "xinhua.org"],
    [
      { platform: "douyin", name: "新华社", uid: "MS4wLjABAAAAxA44mxJVod_Aq5wc0cZrbZHJ2S_DnoJctGpb_mOvsxs" },
      { platform: "kuaishou", name: "新华社", uid: "3xn6c2uptz65rsq" },
      { platform: "kuaishou", name: "快 看", uid: "3xycyqdept5gtn6" },
    ],
  ),
  m(
    "人民日报",
    "central",
    ["人民日报", "人民网", "人民日报客户端", "人民日报海外版", "人民日报评论", "人民视频", "侠客岛", "人民网西藏频道", "人民网评", "人民日报新媒体"],
    ["people.com.cn", "people.cn", "peopleapp.com"],
    [
      { platform: "douyin", name: "人民日报", uid: "MS4wLjABAAAA8U_l6rBzmy7bcy6xOJel4v0RzoR_wfAubGPeJimN__4" },
      { platform: "kuaishou", name: "人民日报", uid: "3xuk66hz8hvt23e" },
    ],
  ),
  m(
    "中央广播电视总台",
    "central",
    ["中央广播电视总台", "央视新闻", "央视网", "CCTV", "央视频", "新闻联播", "央视财经", "央视新闻客户端", "中国之声", "央广网", "央广新闻", "国际在线", "CGTN", "中央电视台", "中央人民广播电台", "CCTV-1", "CCTV-4", "CCTV-13", "央视一套", "焦点访谈", "新闻1+1", "国家宝藏"],
    ["cctv.com", "cctv.cn", "cnr.cn", "cri.cn", "cgtn.com", "yangshipin.cn"],
    [
      { platform: "douyin", name: "央视新闻", uid: "MS4wLjABAAAAgq8cb7cn9ByhZbmx-XQDdRTvFzmJeBBXOUO4QflP96M" },
      { platform: "douyin", name: "央视网文旅", uid: "MS4wLjABAAAAOBGIKj74NB6N-Zxca8Cm5FMS2ee3AOhv-qIURi-3xk8" },
      { platform: "kuaishou", name: "央视新闻", uid: "3xk46q9cdnvgife" },
      { platform: "kuaishou", name: "央视网", uid: "3xyudn6sz9nwksq" },
      { platform: "kuaishou", name: "央视频", uid: "3xqbri2seru7w4e" },
    ],
  ),
  m(
    "经济日报",
    "central",
    ["经济日报", "中国经济网", "经济日报客户端", "经济日报新闻客户端"],
    ["ce.cn", "paper.ce.cn", "jingji.com.cn"],
    [
      { platform: "douyin", name: "经济日报", uid: "MS4wLjABAAAAAI5NlnACEgEN-kvqlL6rVvZ9XKBXx-Bt_M1RVw8SJJ4" },
      { platform: "kuaishou", name: "经济日报", uid: "3x4qmpv8v6dpzgy" },
      { platform: "kuaishou", name: "经济日报视点", uid: "3xgmg5uvzqv3nc4" },
    ],
  ),
  m(
    "西藏日报",
    "regional",
    ["西藏日报", "中国西藏新闻网", "西藏日报社", "西藏日报汉文版"],
    ["xzxw.com", "epaper.xzxw.com", "xzrb.com.cn"],
    [
      { platform: "douyin", name: "西藏日报", uid: "MS4wLjABAAAA5jvZ5QKUw2XBVmdLWAH-HwJVsN9IMbNiZQv0gXLXojQ" },
      { platform: "douyin", name: "西藏新闻", uid: "MS4wLjABAAAAYVrl-JKpFZ0yyZ3hj1UxtMfvakMNQCUJPgm7-Miu6U0" },
      { platform: "kuaishou", name: "西藏日报", uid: "3xfz4rm4q8saivc" },
    ],
  ),
  m(
    "西藏广播电视台",
    "regional",
    ["西藏广播电视台", "西藏卫视", "西藏电视台", "西藏人民广播电台", "西藏之声", "珠峰云", "西藏网络广播电视台", "西藏广电"],
    ["vtibet.cn", "vtibet.com"],
    [
      { platform: "douyin", name: "西藏广播电视台", uid: "MS4wLjABAAAAf396o-oKqHSDbrSsyJ9-oOFB99JPRuETILV37SE8cW5NTjVvOsu2Sn5CjmsWtlan" },
      { platform: "kuaishou", name: "西藏广播电视台", uid: "3xzdi2xhk7umvpg" },
    ],
  ),
  m(
    "中国西藏网",
    "central",
    ["中国西藏网"],
    ["tibet.cn"],
    [
      { platform: "douyin", name: "中国西藏网", uid: "MS4wLjABAAAAibXqQFRVxW5RQ4k2YRqeJy3MS5BqOpt9_AKuCfU4Fnk" },
      { platform: "kuaishou", name: "中国西藏网", uid: "3xxzagjvu3q7yw6" },
    ],
  ),
  m("光明日报", "central", ["光明日报", "光明网"], ["gmw.cn"]),
  m("中国日报", "central", ["中国日报", "中国日报网", "China Daily", "中国日报双语新闻"], ["chinadaily.com.cn"]),
  m("中国新闻社", "central", ["中国新闻社", "中国新闻网", "中新网", "中新社", "中新视频"], ["chinanews.com.cn", "chinanews.com"]),
  m("中国青年报", "central", ["中国青年报", "中青报", "中青网", "中国青年网"], ["cyol.com", "youth.cn"]),
  m("中国旅游报", "central", ["中国旅游报", "中国旅游新闻网", "中国旅游新闻客户端"], ["ctnews.com.cn"]),
  m("中国文化报", "central", ["中国文化报", "中国文化传媒网"], ["ccdy.cn"]),
  m("西藏商报", "regional", ["西藏商报"], []),
  m("拉萨日报", "regional", ["拉萨日报", "拉萨晚报", "拉萨融媒"], []),
  m("西藏发布", "gov", ["西藏发布"], ["xizang.gov.cn"]),
  m(
    "西藏文旅",
    "gov",
    ["西藏文旅", "西藏自治区文化和旅游厅", "文化西藏", "西藏旅游发布"],
    ["wlt.xizang.gov.cn"],
    [
      { platform: "douyin", name: "西藏文旅", uid: "MS4wLjABAAAA58iQKgdXIup-18sRcwX-V1K0PBllitsINZrQ09mczKU" },
      { platform: "kuaishou", name: "西藏文旅", uid: "3xpvmnn35kdnmby" },
    ],
  ),
  m("地市政务新媒体", "gov", ["拉萨发布", "日喀则发布", "昌都发布", "林芝发布", "山南发布", "那曲发布", "阿里发布", "拉萨文旅", "日喀则文旅", "昌都文旅", "林芝文旅", "山南文旅", "那曲文旅", "阿里文旅", "林芝市文化和旅游局", "拉萨市文化和旅游局"], []),
];

/** 需求里点名的六家（专报默认统计这些） */
export const DEFAULT_SPECIAL_MEDIA = ["新华社", "人民日报", "中央广播电视总台", "西藏日报", "西藏广播电视台", "经济日报"];

const clean = (v: string | null | undefined) => normText(String(v ?? "").replace(/^@+/, "")).replace(/\s+/g, "");

type CompiledMedia = { entry: MediaEntry; names: string[] };

let cache: { key: MediaEntry[]; list: CompiledMedia[] } | null = null;

function compiled(registry: MediaEntry[]): CompiledMedia[] {
  if (cache?.key !== registry) cache = { key: registry, list: registry.filter((e) => e.enabled).map((entry) => ({ entry, names: [entry.name, ...entry.aliases, ...entry.accounts.map((a) => a.name)].map(clean).filter(Boolean) })) };
  return cache.list;
}

export type MediaMatch = { name: string; level: MediaLevel };

/** 识别发布媒体；不是媒体库里的媒体返回 null */
export function matchMedia(item: { url: string; author?: string | null; siteName?: string | null }, registry: MediaEntry[]): MediaMatch | null {
  const list = compiled(registry);
  const host = hostOf(item.url);
  if (host) {
    // 最具体的域名优先：wlt.xizang.gov.cn 算「西藏文旅」，不算 xizang.gov.cn 的「西藏发布」
    let byDomain: { c: CompiledMedia; len: number } | null = null;
    for (const c of list) {
      for (const d of c.entry.domains) if (domainMatches(host, d) && (!byDomain || d.length > byDomain.len)) byDomain = { c, len: d.length };
    }
    if (byDomain) return { name: byDomain.c.entry.name, level: byDomain.c.entry.level };
  }
  const who = [clean(item.author), clean(item.siteName)].filter(Boolean);
  if (!who.length) return null;
  for (const c of list) if (who.some((w) => c.names.includes(w))) return { name: c.entry.name, level: c.entry.level };
  // 前缀：取最长的名称，避免「人民日报海外版」被更短的名称抢走
  let best: { c: CompiledMedia; len: number } | null = null;
  for (const c of list) {
    for (const n of c.names) {
      if (n.length < 3) continue;
      if (who.some((w) => w.startsWith(n)) && (!best || n.length > best.len)) best = { c, len: n.length };
    }
  }
  return best ? { name: best.c.entry.name, level: best.c.entry.level } : null;
}
