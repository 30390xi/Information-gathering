/**
 * 左侧菜单的结构（RuoYi 式多级菜单）。「监测项目」下的项目是动态的，随项目列表变化。
 */
import type { LucideIcon } from "lucide-react";
import {
  Bot,
  BookMarked,
  ClipboardList,
  FileBarChart,
  FileSpreadsheet,
  MountainSnow,
  Settings2,
  Database,
  FileText,
  FolderKanban,
  History,
  House,
  KeyRound,
  Library,
  List,
  ListChecks,
  Monitor,
  Plug,
  Plus,
  Radar,
  Rss,
  Send,
  Settings,
  SlidersHorizontal,
} from "lucide-react";
import type { ProjectView } from "../../../shared/types.ts";
import { STATUS_META, projectStatus, type ProjectStatus } from "../ui.tsx";

export type MenuNode = {
  key: string;
  title: string;
  icon?: LucideIcon;
  /** 有 path 的是可以点开的页面；有 children 的是可折叠的目录 */
  path?: string;
  children?: MenuNode[];
  /** 项目节点：舆情状态、未读数、是否在采集、是否停用 */
  status?: ProjectStatus;
  badge?: number;
  running?: boolean;
  dim?: boolean;
};

export function buildMenu(projects: ProjectView[]): MenuNode[] {
  const projectNodes: MenuNode[] = [...projects]
    .sort((a, b) => STATUS_META[projectStatus(a)].order - STATUS_META[projectStatus(b)].order || a.name.localeCompare(b.name, "zh-CN"))
    .map((p) => ({
      key: `project-${p.id}`,
      title: p.name,
      path: `/p/${p.id}`,
      status: projectStatus(p),
      badge: p.stats.unread,
      running: p.running,
      dim: !p.enabled,
    }));
  return [
    { key: "home", title: "首页", icon: House, path: "/" },
    {
      key: "monitor",
      title: "舆情监测",
      icon: Radar,
      children: [
        { key: "monitor-projects", title: "监测项目", icon: FolderKanban, children: [...projectNodes, { key: "project-new", title: "新建项目", icon: Plus, path: "/new" }] },
        { key: "projects", title: "项目管理", icon: ListChecks, path: "/projects" },
        { key: "briefs", title: "舆情简报", icon: FileText, path: "/briefs" },
      ],
    },
    {
      key: "tibet",
      title: "西藏专项",
      icon: MountainSnow,
      children: [
        { key: "reports", title: "报告中心", icon: FileBarChart, path: "/reports" },
        { key: "dataTools", title: "数据导出与补齐", icon: FileSpreadsheet, path: "/data" },
        { key: "keywords", title: "关键词库", icon: BookMarked, path: "/keywords" },
        { key: "tibetSettings", title: "专项设置", icon: Settings2, path: "/tibet" },
      ],
    },
    {
      key: "collect",
      title: "采集管理",
      icon: Database,
      children: [
        { key: "results", title: "采集结果", icon: ClipboardList, path: "/results" },
        { key: "items", title: "内容库", icon: Library, path: "/items" },
        { key: "runs", title: "采集记录", icon: History, path: "/runs" },
      ],
    },
    {
      key: "source",
      title: "信息源",
      icon: Rss,
      children: [
        { key: "sources", title: "信息源列表", icon: List, path: "/sources" },
        { key: "source-new", title: "添加信息源", icon: Plus, path: "/sources/new" },
      ],
    },
    {
      key: "system",
      title: "系统设置",
      icon: Settings,
      children: [
        { key: "settings-ai", title: "AI 模型", icon: Bot, path: "/settings/ai" },
        { key: "settings-collect", title: "采集与保留", icon: SlidersHorizontal, path: "/settings/collect" },
        { key: "settings-accounts", title: "平台账号", icon: KeyRound, path: "/settings/accounts" },
        { key: "settings-collector", title: "本机采集器", icon: Monitor, path: "/settings/collector" },
        { key: "settings-brief", title: "推送与预警", icon: Send, path: "/settings/brief" },
        { key: "api", title: "开放接口", icon: Plug, path: "/api" },
      ],
    },
  ];
}

/** 从根到 key 的路径（含 key 本身）；找不到返回 [] */
export function findTrail(nodes: MenuNode[], key: string): MenuNode[] {
  for (const n of nodes) {
    if (n.key === key) return [n];
    if (n.children) {
      const sub = findTrail(n.children, key);
      if (sub.length) return [n, ...sub];
    }
  }
  return [];
}

/** 目录下是否包含 key（用于把祖先目录标成「当前所在」） */
export function containsKey(node: MenuNode, key: string): boolean {
  return node.key === key || Boolean(node.children?.some((c) => containsKey(c, key)));
}
