/**
 * 极简 hash 路由。hash 里的查询串（#/results?runId=12）用于可分享的筛选条件。
 *
 *   #/                      首页
 *   #/projects              项目管理
 *   #/p/3                   项目看板        #/p/3/results 项目采集结果   #/p/3/runs 项目采集记录   #/p/3/briefs 项目简报   #/p/3/edit 项目设置
 *   #/new                   新建项目
 *   #/results               采集结果（全部项目）
 *   #/items                 内容库
 *   #/runs                  采集记录
 *   #/briefs  #/briefs/:id  舆情简报列表、简报详情
 *   #/sources  #/sources/new  #/sources/:id
 *   #/api                   开放接口
 *   #/settings/ai|collect|accounts|collector|brief
 *   #/display               展示模式（会议投屏、办公室副屏；不显示菜单）。?refresh=2&days=14&projects=1,3&theme=dark&title=…
 *   #/reports  #/reports/:id  #/reports/:id/edit  西藏专项：报告中心（日报 / 周报 / 月报 / 专报）、报告详情、修改报告
 *   #/data                  西藏专项：数据导出与补齐
 *   #/keywords              西藏专项：关键词库
 *   #/tibet                 西藏专项设置
 */
import { useEffect, useRef, useState } from "react";

export type SettingsSection = "ai" | "collect" | "accounts" | "collector" | "brief";
export type ProjectTab = "board" | "results" | "runs" | "briefs";

export type Route =
  | { name: "overview" }
  | { name: "projects" }
  | { name: "project"; id: number; tab: ProjectTab }
  | { name: "projectEdit"; id: number }
  | { name: "projectNew" }
  | { name: "results" }
  | { name: "items" }
  | { name: "runs" }
  | { name: "briefs" }
  | { name: "brief"; id: number }
  | { name: "sources" }
  | { name: "sourceNew" }
  | { name: "sourceEdit"; id: string }
  | { name: "api" }
  | { name: "settings"; section: SettingsSection }
  | { name: "display" }
  | { name: "reports" }
  | { name: "report"; id: number }
  | { name: "reportEdit"; id: number }
  | { name: "dataTools" }
  | { name: "keywords" }
  | { name: "tibetSettings" };

const SECTIONS: SettingsSection[] = ["ai", "collect", "accounts", "collector", "brief"];

export function parseHash(hash: string): { route: Route; query: URLSearchParams } {
  const raw = hash.replace(/^#/, "") || "/";
  const [path = "/", search = ""] = raw.split("?");
  const query = new URLSearchParams(search);
  const parts = path.split("/").filter(Boolean);
  const route: Route = (() => {
    const [a, b, c] = parts;
    if (!a) return { name: "overview" };
    if (a === "p" && b && /^\d+$/.test(b)) {
      const id = Number(b);
      if (c === "edit") return { name: "projectEdit", id };
      if (c === "results" || c === "runs" || c === "briefs") return { name: "project", id, tab: c };
      return { name: "project", id, tab: "board" };
    }
    if (a === "projects") return { name: "projects" };
    if (a === "new") return { name: "projectNew" };
    if (a === "results") return { name: "results" };
    if (a === "items") return { name: "items" };
    if (a === "runs") return { name: "runs" };
    if (a === "briefs") return b && /^\d+$/.test(b) ? { name: "brief", id: Number(b) } : { name: "briefs" };
    if (a === "sources") {
      if (b === "new") return { name: "sourceNew" };
      if (b) return { name: "sourceEdit", id: decodeURIComponent(b) };
      return { name: "sources" };
    }
    if (a === "api") return { name: "api" };
    if (a === "settings") return { name: "settings", section: SECTIONS.includes(b as SettingsSection) ? (b as SettingsSection) : "ai" };
    if (a === "display") return { name: "display" };
    if (a === "reports") {
      if (!b || !/^\d+$/.test(b)) return { name: "reports" };
      return c === "edit" ? { name: "reportEdit", id: Number(b) } : { name: "report", id: Number(b) };
    }
    if (a === "data") return { name: "dataTools" };
    if (a === "keywords") return { name: "keywords" };
    if (a === "tibet") return { name: "tibetSettings" };
    return { name: "overview" };
  })();
  return { route, query };
}

/** 路由对应左侧菜单里的哪一项（用于高亮和展开祖先菜单） */
export function menuKeyOf(route: Route): string {
  switch (route.name) {
    case "overview":
      return "home";
    case "project":
    case "projectEdit":
      return `project-${route.id}`;
    case "projectNew":
      return "project-new";
    case "sourceEdit":
      return "sources";
    case "sourceNew":
      return "source-new";
    case "brief":
      return "briefs";
    case "report":
    case "reportEdit":
      return "reports";
    case "settings":
      return `settings-${route.section}`;
    default:
      return route.name;
  }
}

export function useHashRoute(): { route: Route; query: URLSearchParams } {
  const [state, setState] = useState(() => parseHash(window.location.hash));
  useEffect(() => {
    const on = () => setState(parseHash(window.location.hash));
    window.addEventListener("hashchange", on);
    return () => window.removeEventListener("hashchange", on);
  }, []);
  return state;
}

/**
 * 停留在同一个页面时又点了带筛选条件的链接（侧栏菜单、面包屑、「查看结果」等）：
 * 每次 hashchange 都会产生新的 query 对象，借此重新读取筛选条件。
 * 页面自己用 replaceQuery 写回地址不会触发 hashchange，也就不会进到这里。
 * 注意要比较对象而不是字符串：地址被 replaceQuery 改过之后，点一个和上次导航相同的链接，字符串没变但也需要重置。
 */
export function useQueryNavigation(query: URLSearchParams, onNavigate: (q: URLSearchParams) => void): void {
  const first = useRef(true);
  const cb = useRef(onNavigate);
  cb.current = onNavigate;
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    cb.current(query);
  }, [query]);
}

export function navigate(path: string): void {
  window.location.hash = path.startsWith("#") ? path : `#${path}`;
}

/** 只改 hash 里的查询串，不产生新的历史记录 */
export function replaceQuery(params: Record<string, string | number | null | undefined>): void {
  const raw = window.location.hash.replace(/^#/, "") || "/";
  const [path = "/"] = raw.split("?");
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== "") q.set(k, String(v));
  const s = q.toString();
  history.replaceState(null, "", `#${path}${s ? `?${s}` : ""}`);
}
