import type { SimpleRule } from "../../../shared/radar-rule.ts";
import type { MonitorAi, MonitorNotify, MonitorSearch } from "../../../shared/radar-types.ts";
import { t } from "../lib/i18n.ts";

export type MonitorTemplate = {
  key: string;
  title: string;
  description: string;
  name: string;
  simple: SimpleRule;
  search?: Partial<MonitorSearch>;
  ai?: Partial<MonitorAi>;
  notify?: Partial<MonitorNotify>;
};

/** 新建监控的起点：填好常见场景的关键词骨架，用户只需替换成自己的词。 */
export const TEMPLATES: MonitorTemplate[] = [
  {
    key: "brand",
    title: t("品牌与竞品动态"),
    description: t("盯住公司/产品名在新闻与社区里的新消息，排除招聘和广告"),
    name: t("竞品动态"),
    simple: { anyKeywords: [t("示例公司"), t("示例产品")], allKeywords: [], excludeKeywords: [t("招聘"), t("广告"), t("推广")], field: "text", maxAgeHours: 72, lang: "all", minScore: null },
    search: { providers: ["gnews", "bingnews"], intervalSec: 3600 },
    notify: { mode: "batch", batchMinutes: 60 },
  },
  {
    key: "tech",
    title: t("技术关键词追踪"),
    description: t("跟踪某项技术、框架或协议的新文章、新项目与讨论"),
    name: t("技术追踪"),
    simple: { anyKeywords: ["MCP", "Model Context Protocol"], allKeywords: [], excludeKeywords: [], field: "text", maxAgeHours: 168, lang: "all", minScore: null },
    search: { providers: ["hn", "github"], intervalSec: 7200 },
    notify: { mode: "daily", dailyAt: "09:00" },
  },
  {
    key: "opinion",
    title: t("舆情预警"),
    description: t("品牌名 + 负面词组合，命中即时提醒，适合公关与客服团队"),
    name: t("舆情预警"),
    simple: { anyKeywords: [t("示例品牌")], allKeywords: [], excludeKeywords: [t("招聘")], field: "text", maxAgeHours: 48, lang: "zh", minScore: null },
    search: { providers: ["gnews", "bingnews", "bili"], intervalSec: 1800 },
    ai: { enabled: true, intent: t("只要涉及该品牌的投诉、故障、质量问题、负面报道或争议；正常的产品宣传和中性新闻不要"), minScore: 60 },
    notify: { mode: "instant" },
  },
  {
    key: "policy",
    title: t("政策与招投标"),
    description: t("行业词 + 政策/招标类词同时出现才算，适合销售与政府事务"),
    name: t("政策招标"),
    simple: { anyKeywords: [t("招标"), t("采购"), t("中标"), t("政策")], allKeywords: [t("示例行业")], excludeKeywords: [], field: "text", maxAgeHours: 168, lang: "zh", minScore: null },
    search: { providers: ["gnews", "bingnews"], intervalSec: 7200 },
    notify: { mode: "daily", dailyAt: "08:30" },
  },
  {
    key: "release",
    title: t("版本发布与安全公告"),
    description: t("关心的软件出新版本、发安全公告或曝出漏洞时提醒"),
    name: t("版本与漏洞"),
    simple: { anyKeywords: ["CVE", t("漏洞"), "release", t("发布")], allKeywords: [t("示例软件")], excludeKeywords: [], field: "text", maxAgeHours: 72, lang: "all", minScore: null },
    search: { providers: ["hn", "gnews-en"], intervalSec: 3600 },
    notify: { mode: "instant" },
  },
];
