/**
 * 传播数据的统一口径、舆情等级、重磅稿件。
 *
 * 阅读量：各平台叫法不同（阅读、曝光、播放、浏览），统一叫阅读量；平台不公开的按 0。
 * 互动量：转发 + 评论 + 收藏，默认再加点赞（与以往报告的口径一致，可在设置里关掉）；平台没有的项按 0。
 * 转载量：新闻、数字报没有转发数，用「其它网站上标题相同的报道条数」表示被转载的情况。
 *
 * 舆情等级按《舆情需求数据清单》（阈值可在设置里改）：负面内容看单平台的阅读、转发、评论，
 * 任一项达到特级阈值为Ⅰ级，达到一级阈值为Ⅱ级，其余为Ⅲ级；只在投诉、点评等渠道出现且没达到一级阈值的为Ⅳ级；
 * 正面内容为「正面典型」（传播数据不限）。数字取自采集时平台公开显示的值。
 */
import type { Metrics, OpinionLevel, Platform, SentimentLabel, Spread, TibetRules } from "../../shared/types.ts";

export const DEFAULT_RULES: TibetRules = {
  interactionsIncludeLikes: true,
  levels: {
    l1: { reads: 100_000, shares: 5_000, comments: 2_000 },
    l2: { reads: 10_000, shares: 500, comments: 200 },
    routinePlatforms: ["complaint", "review", "qa"],
  },
  heavy: { frontPage: true, reads: 100_000, interactions: 10_000, shares: 1_000, reprints: 20 },
};

const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.round(v) : 0);

export function spreadOf(m: Metrics, reprints: number, rules: TibetRules): Spread {
  const likes = n(m.likes);
  const comments = n(m.comments);
  const shares = n(m.shares);
  const collects = n(m.collects);
  return {
    reads: n(m.views),
    likes,
    comments,
    shares,
    collects,
    interactions: shares + comments + collects + (rules.interactionsIncludeLikes ? likes : 0),
    reprints: n(reprints),
  };
}

export function opinionLevel(label: SentimentLabel | "pending" | "irrelevant" | null, spread: Spread, platform: Platform, rules: TibetRules): OpinionLevel | null {
  if (label === "positive") return "positive";
  if (label !== "negative") return null;
  const { l1, l2, routinePlatforms } = rules.levels;
  const reach = (t: { reads: number; shares: number; comments: number }) =>
    (t.reads > 0 && spread.reads >= t.reads) || (t.shares > 0 && spread.shares >= t.shares) || (t.comments > 0 && spread.comments >= t.comments);
  if (reach(l1)) return "l1";
  if (reach(l2)) return "l2";
  if (routinePlatforms.includes(platform)) return "l4";
  return "l3";
}

/** 头版 / 一版（数字报的版面名，例如「01版：要闻」「第01版 要闻」「头版」） */
export function isFrontPage(section: string | null | undefined): boolean {
  return Boolean(section) && /^(第?\s*0?1\s*版|头版|一版)/.test(section!.trim());
}

/** 重磅稿件：人工标注优先；否则要求是官方媒体发布，且是头版稿件或传播数据达到其一阈值；标题写明「重磅」的也算 */
export function isHeavy(input: { manual: boolean | null; media: string | null; section: string | null; title: string; spread: Spread }, rules: TibetRules): boolean {
  if (input.manual !== null) return input.manual;
  if (!input.media) return false;
  const h = rules.heavy;
  if (h.frontPage && isFrontPage(input.section)) return true;
  if (/^\s*[【\[]?\s*重磅/.test(input.title)) return true;
  const s = input.spread;
  return (h.reads > 0 && s.reads >= h.reads) || (h.interactions > 0 && s.interactions >= h.interactions) || (h.shares > 0 && s.shares >= h.shares) || (h.reprints > 0 && s.reprints >= h.reprints);
}

/** 「12.6万」「1.0万」「3227」：报告表格里的数字写法（与以往报告一致，万保留一位小数）；0 写「0」 */
export function fmtCount(v: number): string {
  if (!v) return "0";
  if (v >= 100_000_000) return `${(v / 100_000_000).toFixed(1)}亿`;
  if (v >= 10_000) return `${(v / 10_000).toFixed(1)}万`;
  return String(v);
}
