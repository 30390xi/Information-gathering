import type { ItemComment, Metrics, Platform } from "../../shared/types.ts";

/** 各信息源采到的一条原始内容，入库前统一成这个形状。 */
export type RawItem = {
  url: string;
  title: string;
  summary?: string | null;
  /** 正文（有的源直接给，比如 DeepSeek 搜索；新闻源通常要再抓详情页） */
  content?: string | null;
  author?: string | null;
  /** 媒体或站点名，例如「四川在线」 */
  siteName?: string | null;
  publishedAt?: string | null;
  imageUrl?: string | null;
  /** 不填时用信息源的平台 */
  platform?: Platform;
  metrics?: Metrics;
  /** 版面 / 栏目（数字报：「01版：要闻」） */
  section?: string | null;
  /** 热门评论（本机采集器打开抖音、小红书详情页读到的） */
  comments?: ItemComment[];
  raw?: unknown;
};

export type SearchOptions = {
  query: string;
  /** 最多返回多少条 */
  limit: number;
  log: (message: string) => void;
};
