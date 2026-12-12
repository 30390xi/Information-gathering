import { createContext, useContext, useEffect, useMemo, useState } from "react";
import type { ProjectView } from "../../shared/types.ts";
import { api, onUnauthorized } from "./lib/api.ts";
import { useApi } from "./lib/hooks.ts";
import { menuKeyOf, useHashRoute, type Route } from "./lib/router.ts";
import { Spinner, ToastProvider } from "./ui.tsx";
import { buildMenu, findTrail, type MenuNode } from "./layout/menu.ts";
import { Sidebar } from "./layout/Sidebar.tsx";
import { Navbar, type Crumb } from "./layout/Navbar.tsx";
import { Login } from "./pages/Login.tsx";
import { Overview } from "./pages/Overview.tsx";
import { ProjectPage } from "./pages/ProjectPage.tsx";
import { ProjectEditor } from "./pages/ProjectEditor.tsx";
import { ProjectsManage } from "./pages/ProjectsManage.tsx";
import { ResultsManager } from "./pages/Results.tsx";
import { ItemsLibrary } from "./pages/Items.tsx";
import { SourcesPage } from "./pages/Sources.tsx";
import { SourceEditor } from "./pages/SourceEditor.tsx";
import { RunsPage } from "./pages/Runs.tsx";
import { ApiPage } from "./pages/ApiPage.tsx";
import { SettingsPage } from "./pages/Settings.tsx";
import { BriefDetail, BriefsPage } from "./pages/Briefs.tsx";
import { DisplayMode } from "./pages/Display.tsx";
import { ReportDetail, ReportEditor, ReportsPage } from "./pages/Reports.tsx";
import { DataToolsPage } from "./pages/DataTools.tsx";
import { KeywordLibraryPage } from "./pages/KeywordLibrary.tsx";
import { TibetSettingsPage } from "./pages/TibetSettings.tsx";

type ProjectsCtx = { projects: ProjectView[]; reload: () => Promise<void>; loading: boolean };
const ProjectsContext = createContext<ProjectsCtx>({ projects: [], reload: async () => undefined, loading: true });
export const useProjects = () => useContext(ProjectsContext);

export function App() {
  const [auth, setAuth] = useState<{ required: boolean; loggedIn: boolean } | null>(null);
  useEffect(() => {
    api.get<{ required: boolean; loggedIn: boolean }>("/api/auth/status").then(setAuth, () => setAuth({ required: false, loggedIn: true }));
    return onUnauthorized(() => setAuth((a) => ({ required: a?.required ?? true, loggedIn: false })));
  }, []);
  if (!auth) {
    return (
      <div className="grid h-full place-items-center">
        <Spinner />
      </div>
    );
  }
  return <ToastProvider>{auth.required && !auth.loggedIn ? <Login onDone={() => setAuth({ required: true, loggedIn: true })} /> : <Main authRequired={auth.required} />}</ToastProvider>;
}

/** 展示模式单独占满屏幕（没有菜单和顶栏），其它页面套在后台布局里 */
function Main({ authRequired }: { authRequired: boolean }) {
  const { route, query } = useHashRoute();
  if (route.name === "display") return <DisplayMode query={query} />;
  return <Shell authRequired={authRequired} route={route} query={query} />;
}

const COLLAPSE_KEY = "yq_sidebar_collapsed";

/** 布局：左侧菜单 + 右侧（顶部导航条 + 内容区） */
function Shell({ authRequired, route, query }: { authRequired: boolean; route: Exclude<Route, { name: "display" }>; query: URLSearchParams }) {
  const projects = useApi<ProjectView[]>("/api/projects", { refreshMs: 30_000 });
  const [collapsed, setCollapsed] = useState(() => localStorage.getItem(COLLAPSE_KEY) === "1");
  const [mobileOpen, setMobileOpen] = useState(false);
  const ctx = useMemo<ProjectsCtx>(() => ({ projects: projects.data ?? [], reload: projects.reload, loading: projects.loading && !projects.data }), [projects.data, projects.reload, projects.loading]);

  useEffect(() => setMobileOpen(false), [route]);
  useEffect(() => {
    localStorage.setItem(COLLAPSE_KEY, collapsed ? "1" : "0");
  }, [collapsed]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey || e.key.toLowerCase() !== "b") return;
      const el = e.target as HTMLElement | null;
      if (el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT" || el.isContentEditable)) return;
      e.preventDefault();
      setCollapsed((c) => !c);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  // 有项目在采集时 5 秒刷新一次，菜单上的「采集中」与未读数跟着更新
  const anyRunning = (projects.data ?? []).some((p) => p.running);
  useEffect(() => {
    if (!anyRunning) return;
    const t = setInterval(() => void projects.reload(), 5_000);
    return () => clearInterval(t);
  }, [anyRunning, projects.reload]);

  const menu = useMemo(() => buildMenu(projects.data ?? []), [projects.data]);
  const activeKey = menuKeyOf(route);
  const crumbs = useMemo(() => breadcrumbs(menu, route, projects.data ?? []), [menu, route, projects.data]);

  useEffect(() => {
    document.title = `${crumbs[crumbs.length - 1]?.title ?? "首页"} · 舆情监测`;
  }, [crumbs]);

  return (
    <ProjectsContext.Provider value={ctx}>
      <div className="flex min-h-full">
        <Sidebar
          menu={menu}
          activeKey={activeKey}
          collapsed={collapsed}
          onToggleCollapsed={() => setCollapsed((c) => !c)}
          mobileOpen={mobileOpen}
          onCloseMobile={() => setMobileOpen(false)}
        />
        <div className="flex min-w-0 flex-1 flex-col">
          <Navbar crumbs={crumbs} collapsed={collapsed} onToggleCollapsed={() => setCollapsed((c) => !c)} onOpenMobile={() => setMobileOpen(true)} authRequired={authRequired} />
          <main className="min-w-0 flex-1 px-4 py-5 md:px-6 print:p-0">
            <Page route={route} query={query} />
          </main>
        </div>
      </div>
    </ProjectsContext.Provider>
  );
}

/** 面包屑：沿菜单路径生成；项目的子页面、信息源编辑等不在菜单里的页面补一节 */
function breadcrumbs(menu: MenuNode[], route: Route, projects: ProjectView[]): Crumb[] {
  const home: Crumb = { title: "首页", href: "#/" };
  if (route.name === "overview") return [{ title: "首页" }];
  const trail = findTrail(menu, menuKeyOf(route)).map((n): Crumb => ({ title: n.title, href: n.path ? `#${n.path}` : undefined }));
  const extra: Crumb[] = [];
  if (route.name === "project" || route.name === "projectEdit") {
    if (!trail.length) {
      const p = projects.find((x) => x.id === route.id);
      trail.push({ title: "舆情监测" }, { title: "监测项目" }, { title: p?.name ?? `项目 ${route.id}`, href: `#/p/${route.id}` });
    }
    const tab =
      route.name === "projectEdit" ? "项目设置" : route.tab === "results" ? "采集结果" : route.tab === "runs" ? "采集记录" : route.tab === "briefs" ? "舆情简报" : null;
    if (tab) extra.push({ title: tab });
  }
  if (route.name === "sourceEdit") extra.push({ title: "编辑信息源" });
  if (route.name === "brief") extra.push({ title: "简报详情" });
  if (route.name === "report") extra.push({ title: "报告详情" });
  if (route.name === "reportEdit") extra.push({ title: "报告详情", href: `#/reports/${route.id}` }, { title: "修改报告" });
  return [home, ...trail, ...extra];
}

function Page({ route, query }: { route: Exclude<Route, { name: "display" }>; query: URLSearchParams }) {
  switch (route.name) {
    case "overview":
      return <Overview />;
    case "projects":
      return (
        <ListPage title="项目管理" hint="所有监测项目一览：启停、立即采集、批量操作。">
          <ProjectsManage />
        </ListPage>
      );
    case "project":
      return <ProjectPage key={route.id} id={route.id} tab={route.tab} query={query} />;
    case "projectEdit":
      return <ProjectEditor key={route.id} id={route.id} />;
    case "projectNew":
      return <ProjectEditor key="new" id={null} />;
    case "results":
      return (
        <ListPage title="采集结果" hint="所有项目采集到的舆情：按条件筛选，批量标记已读、校正、重新研判、删除或导出。删除的条目进回收站，可以恢复。">
          <ResultsManager query={query} />
        </ListPage>
      );
    case "items":
      return (
        <ListPage title="内容库" hint="所有采集到的原始内容，包括没有命中任何项目的。改了项目关键词后可以在这里重新匹配。">
          <ItemsLibrary query={query} />
        </ListPage>
      );
    case "runs":
      return <RunsPage />;
    case "briefs":
      return <BriefsPage />;
    case "brief":
      return <BriefDetail key={route.id} id={route.id} />;
    case "sources":
      return <SourcesPage />;
    case "sourceNew":
      return <SourceEditor key="new" id={null} />;
    case "sourceEdit":
      return <SourceEditor key={route.id} id={route.id} />;
    case "api":
      return <ApiPage />;
    case "settings":
      return <SettingsPage key={route.section} section={route.section} />;
    case "reports":
      return <ReportsPage />;
    case "report":
      return <ReportDetail key={route.id} id={route.id} />;
    case "reportEdit":
      return <ReportEditor key={route.id} id={route.id} />;
    case "dataTools":
      return <DataToolsPage />;
    case "keywords":
      return <KeywordLibraryPage />;
    case "tibetSettings":
      return <TibetSettingsPage />;
  }
}

function ListPage({ title, hint, children }: { title: string; hint: string; children: React.ReactNode }) {
  return (
    <div className="max-w-[1480px]">
      <header className="mb-4">
        <h1 className="text-[26px] font-bold">{title}</h1>
        <p className="mt-1.5 max-w-[60em] text-ink-2">{hint}</p>
      </header>
      {children}
    </div>
  );
}
