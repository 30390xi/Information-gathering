/**
 * 体裁：按平台、版面 / 栏目和标题写法判断（消息、通讯、评论、访谈、图片、图文、短视频、直播、专题）。
 * 判断不准的可以在详情里人工改。
 */
import type { Genre, Platform } from "../../shared/types.ts";

const VIDEO_PLATFORMS = new Set<Platform>(["douyin", "kuaishou", "channels", "video"]);
const POST_PLATFORMS = new Set<Platform>(["weibo", "xhs", "forum", "qa", "review", "complaint"]);

const LIVE_RE = /直播|正在播|连线现场/;
const COMMENT_RE = /评论员|时评|快评|锐评|短评|社论|微评|热评|钟声|人民论坛|今日谈|新华时评|央视快评|国际锐评|人民时评|观察者说|[一二三四五六七八九十]论|^\s*[【\[（(]?\s*(评论|观点|评)\s*[】\]）)｜|:：]/;
const INTERVIEW_RE = /专访|访谈|对话|面对面|答记者问|记者问|访问记/;
const PHOTO_RE = /组图|图集|图片新闻|高清图|图说|镜头|影像|摄影|航拍|[｜|]\s*图\s*$|^\s*[【\[（(]?\s*图\s*[】\]）)｜|:：]/;
const SPECIAL_RE = /专题|系列报道之|特别策划/;
const FEATURE_RE = /通讯|纪实|走进|探访|蹲点|记者手记|一线|调查|特写|见闻|侧记|追记|速写|行进中国|在一线|故事|变迁|的一天|记事|纪行/;
const VIDEO_RE = /^\s*[【\[（(]?\s*(视频|微视频|短视频|Vlog|vlog)\s*[】\]）)｜|:：]|微纪录片|微视频/;

export function genreOf(input: { platform: Platform; title: string; section?: string | null; url?: string | null }): Genre {
  const title = input.title ?? "";
  const section = input.section ?? "";
  if (LIVE_RE.test(title)) return "直播";
  if (VIDEO_PLATFORMS.has(input.platform) || VIDEO_RE.test(title) || /\/video\//i.test(input.url ?? "")) return "短视频";
  if (POST_PLATFORMS.has(input.platform)) return "图文";
  if (/评论|观点|时评/.test(section) || COMMENT_RE.test(title)) return "评论";
  if (INTERVIEW_RE.test(title)) return "访谈";
  if (/视觉|图片|摄影/.test(section) || PHOTO_RE.test(title)) return "图片";
  if (SPECIAL_RE.test(title)) return "专题";
  if (/特别报道|纪实|深度/.test(section) || FEATURE_RE.test(title)) return "通讯";
  return input.platform === "wechat" || input.platform === "toutiao" || input.platform === "selfmedia" ? "图文" : "消息";
}
