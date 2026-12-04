import { defineConfig } from "vitepress";

export default defineConfig({
  lang: "zh-CN",
  title: "信息雷达",
  description: "自定义规则的自托管信息监控：规则匹配、主动搜索、AI 相关性判定与按需推送",
  base: "/Information-gathering/",
  head: [["link", { rel: "icon", href: "/Information-gathering/logo.svg" }]],
  lastUpdated: true,
  markdown: {
    languages: ["dotenv", "nginx"],
    languageAlias: { env: "dotenv", caddyfile: "nginx" },
  },
  themeConfig: {
    logo: "/logo.svg",
    nav: [
      { text: "部署指南", link: "/deploy" },
      { text: "AI 部署", link: "/ai-deploy" },
      { text: "信息雷达", link: "/radar" },
      { text: "数据源", link: "/data-sources" },
      { text: "推送系统", link: "/push" },
      { text: "GitHub", link: "https://github.com/30390xi/Information-gathering" },
    ],
    sidebar: [
      {
        text: "总览",
        items: [
          { text: "能力清单", link: "/features" },
          { text: "信息雷达：自定义监控", link: "/radar" },
        ],
      },
      {
        text: "上手与运维",
        items: [
          { text: "部署与运维", link: "/deploy" },
          { text: "交给 AI 一键部署", link: "/ai-deploy" },
          { text: "公网部署与安全边界", link: "/security" },
          { text: "公开站：登录与个人隔离", link: "/accounts" },
        ],
      },
      {
        text: "分类与治理",
        items: [
          { text: "分类设置与人工纠正", link: "/classification" },
          { text: "获取方式 obtain", link: "/obtain" },
          { text: "AI 语义审核", link: "/ai" },
          { text: "分类抽样核对", link: "/classification-review" },
        ],
      },
      {
        text: "采集与推送",
        items: [
          { text: "数据源与可达性", link: "/data-sources" },
          { text: "多路由推送系统", link: "/push" },
          { text: "时效性与价格筛选", link: "/timing" },
        ],
      },
      {
        text: "工具与采集",
        items: [
          { text: "命令行工具", link: "/cli" },
          { text: "登录态站点采集", link: "/login-sites" },
        ],
      },
      {
        text: "界面与架构",
        items: [
          { text: "工作台结构与数据边界", link: "/workspace-architecture" },
          { text: "操作流程与联动检查", link: "/ui-review" },
          { text: "早期 UI 改造记录", link: "/ui-v2" },
        ],
      },
    ],
    socialLinks: [{ icon: "github", link: "https://github.com/30390xi/Information-gathering" }],
    outline: { label: "本页目录", level: [2, 3] },
    docFooter: { prev: "上一篇", next: "下一篇" },
    lastUpdated: { text: "最后更新" },
    search: { provider: "local" },
    editLink: {
      pattern: "https://github.com/30390xi/Information-gathering/edit/main/docs/:path",
      text: "在 GitHub 上编辑此页",
    },
    footer: {
      message: "MIT License · 数据与内容版权归各自来源所有",
      copyright: "自托管聚合雷达站",
    },
  },
});
