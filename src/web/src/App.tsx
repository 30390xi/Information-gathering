import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { LoaderCircle, LogOut, Menu, Monitor, Moon, Plus, Search, Sun, X } from "lucide-react";
import type { ProjectView } from "../../shared/types.ts";
import { api, onUnauthorized } from "./lib/api.ts";
import { useApi } from "./lib/hooks.ts";
import { navigate, useHashRoute, type Route } from "./lib/router.ts";
import { Button, Spinner, StatusMark, STATUS_META, ToastProvider, cx, projectStatus } from "./ui.tsx";
import { Login } from "./pages/Login.tsx";
import { Overview } from "./pages/Overview.tsx";
import { ProjectPage } from "./pages/ProjectPage.tsx";
import { ProjectEditor } from "./pages/ProjectEditor.tsx";
import { SourcesPage } from "./pages/Sources.tsx";
import { SourceEditor } from "./pages/SourceEditor.tsx";
import { RunsPage } from "./pages/Runs.tsx";
import { ApiPage } from "./pages/ApiPage.tsx";
import { SettingsPage } from "./pages/Settings.tsx";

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
  return <ToastProvider>{auth.required && !auth.loggedIn ? <Login onDone={() => setAuth({ required: true, loggedIn: true })} /> : <Shell authRequired={auth.required} />}</ToastProvider>;
}

const NAV: { path: string; label: string; match: Route["name"][] }[] = [
  { path: "/", label: "总览", match: ["overview"] },
  { path: "/sources", label: "信息源", match: ["sources", "sourceNew", "sourceEdit"] },
  { path: "/runs", label: "采集记录", match: ["runs"] },
  { path: "/api", label: "开放接口", match: ["api"] },
  { path: "/settings", label: "设置", match: ["settings"] },
];

function Shell({ authRequired }: { authRequired: boolean }) {
  const { route, query } = useHashRoute();
  const projects = useApi<ProjectView[]>("/api/projects", { refreshMs: 30_000 });
  const [railOpen, setRailOpen] = useState(false);
  const ctx = useMemo<ProjectsCtx>(() => ({ projects: projects.data ?? [], reload: projects.reload, loading: projects.loading && !projects.data }), [projects.data, projects.reload, projects.loading]);
  useEffect(() => setRailOpen(false), [route]);
  const anyRunning = (projects.data ?? []).some((p) => p.running);
  useEffect(() => {
    if (!anyRunning) return;
    const t = setInterval(() => void projects.reload(), 5_000);
    return () => clearInterval(t);
  }, [anyRunning, projects.reload]);

  return (
    <ProjectsContext.Provider value={ctx}>
      <div className="flex min-h-full flex-col">
        <header className="on-sign sticky top-0 z-30 bg-sign text-white">
          <div className="flex h-13 items-center gap-1 px-3 md:px-4">
            <button type="button" className="mr-1 rounded p-1.5 hover:bg-white/10 lg:hidden" aria-label="打开项目列表" onClick={() => setRailOpen(true)}>
              <Menu className="size-5" aria-hidden />
            </button>
            <a href="#/" className="mr-4 flex items-center gap-2.5 rounded no-underline">
              <SignMark />
              <span className="hidden text-[17px] font-bold tracking-wide sm:inline">舆情监测</span>
            </a>
            <nav aria-label="主导航" className="flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto">
              {NAV.map((n) => {
                const on = n.match.includes(route.name);
                return (
                  <a
                    key={n.path}
                    href={`#${n.path}`}
                    aria-current={on ? "page" : undefined}
                    className={cx("rounded px-3 py-1.5 text-[14px] whitespace-nowrap no-underline transition-colors", on ? "bg-white text-sign font-semibold" : "text-white/85 hover:bg-white/10 hover:text-white")}
                  >
                    {n.label}
                  </a>
                );
              })}
            </nav>
            <ThemeToggle />
            {authRequired && (
              <button
                type="button"
                aria-label="退出登录"
                title="退出登录"
                className="rounded p-2 text-white/85 hover:bg-white/10 hover:text-white"
                onClick={() => void api.post("/api/auth/logout").finally(() => window.location.reload())}
              >
                <LogOut className="size-4" aria-hidden />
              </button>
            )}
          </div>
        </header>
        <div className="flex flex-1">
          <ProjectRail open={railOpen} onClose={() => setRailOpen(false)} activeId={"id" in route && typeof route.id === "number" ? route.id : null} />
          <main className="min-w-0 flex-1 px-4 py-5 md:px-7 md:py-6">
            <Page route={route} query={query} />
          </main>
        </div>
      </div>
    </ProjectsContext.Provider>
  );
}

/** 导视牌标识：一块小棕牌上的口碑波形 */
function SignMark() {
  return (
    <svg viewBox="0 0 28 28" className="size-7 shrink-0" aria-hidden>
      <rect width="28" height="28" rx="6" fill="#ffffff" />
      <g fill="var(--c-sign)">
        <rect x="5" y="8" width="3" height="5.5" rx="1" />
        <rect x="10" y="5" width="3" height="8.5" rx="1" />
        <rect x="15" y="9.5" width="3" height="4" rx="1" />
        <rect x="20" y="7" width="3" height="6.5" rx="1" />
      </g>
      <g fill="#d9442f">
        <rect x="5" y="15" width="3" height="2.5" rx="1" />
        <rect x="10" y="15" width="3" height="2" rx="1" />
        <rect x="15" y="15" width="3" height="7" rx="1" />
        <rect x="20" y="15" width="3" height="3.5" rx="1" />
      </g>
    </svg>
  );
}

function ThemeToggle() {
  const [mode, setMode] = useState<"auto" | "light" | "dark">(() => (localStorage.getItem("yq_theme") as "light" | "dark" | null) ?? "auto");
  const next = mode === "auto" ? "light" : mode === "light" ? "dark" : "auto";
  const Icon = mode === "auto" ? Monitor : mode === "light" ? Sun : Moon;
  const text = { auto: "跟随系统", light: "浅色", dark: "深色" };
  return (
    <button
      type="button"
      title={`主题：${text[mode]}（点击切换为${text[next]}）`}
      aria-label={`主题：${text[mode]}，点击切换为${text[next]}`}
      className="rounded p-2 text-white/85 hover:bg-white/10 hover:text-white"
      onClick={() => {
        setMode(next);
        if (next === "auto") {
          localStorage.removeItem("yq_theme");
          delete document.documentElement.dataset.theme;
        } else {
          localStorage.setItem("yq_theme", next);
          document.documentElement.dataset.theme = next;
        }
      }}
    >
      <Icon className="size-4" aria-hidden />
    </button>
  );
}

function ProjectRail({ open, onClose, activeId }: { open: boolean; onClose: () => void; activeId: number | null }) {
  const { projects, loading } = useProjects();
  const [q, setQ] = useState("");
  const sorted = useMemo(() => {
    const list = projects.filter((p) => !q.trim() || p.name.includes(q.trim()) || p.keywords.some((k) => k.includes(q.trim())));
    return [...list].sort((a, b) => STATUS_META[projectStatus(a)].order - STATUS_META[projectStatus(b)].order || a.name.localeCompare(b.name, "zh-CN"));
  }, [projects, q]);

  const body: ReactNode = (
    <div className="flex h-full flex-col">
      <div className="flex items-center justify-between px-4 pt-4 pb-2">
        <h2 className="text-[13px] font-semibold text-ink-2">项目 {projects.length ? <span className="tnum font-normal">（{projects.length}）</span> : null}</h2>
        <Button size="sm" variant="ghost" icon={<Plus className="size-4" aria-hidden />} onClick={() => navigate("/new")}>
          新建
        </Button>
      </div>
      {projects.length > 8 && (
        <div className="px-3 pb-2">
          <label className="relative block">
            <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-ink-3" aria-hidden />
            <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="找项目" aria-label="按名称或关键词找项目" className="field !py-1.5 !pl-8 text-[13px]" />
          </label>
        </div>
      )}
      <nav aria-label="项目列表" className="flex-1 overflow-y-auto px-2 pb-4">
        {loading && <div className="px-2 py-3"><Spinner /></div>}
        {!loading && !projects.length && (
          <p className="px-2 py-3 text-[13px] leading-relaxed text-ink-2">
            还没有项目。每个景区建一个项目，填上景区名作为关键词，系统就会按周期去各个信息源搜索。
          </p>
        )}
        <ul className="list-none space-y-px p-0">
          {sorted.map((p) => {
            const status = projectStatus(p);
            const on = p.id === activeId;
            return (
              <li key={p.id}>
                <a
                  href={`#/p/${p.id}`}
                  aria-current={on ? "page" : undefined}
                  className={cx("flex items-center gap-2 rounded-md px-2 py-1.5 no-underline transition-colors", on ? "bg-sign-wash" : "hover:bg-sunken")}
                >
                  <StatusMark status={status} withText={false} />
                  <span className={cx("min-w-0 flex-1 truncate", on ? "font-semibold" : "", !p.enabled && "text-ink-3")}>{p.name}</span>
                  {p.running ? (
                    <LoaderCircle className="size-3.5 animate-spin text-ink-3" aria-label="采集中" />
                  ) : p.stats.unread > 0 ? (
                    <span className="tnum text-[12px] text-ink-3" title={`${p.stats.unread} 条未读`}>
                      {p.stats.unread > 999 ? "999+" : p.stats.unread}
                    </span>
                  ) : null}
                </a>
              </li>
            );
          })}
        </ul>
      </nav>
    </div>
  );

  return (
    <>
      <aside className="sticky top-13 hidden h-[calc(100dvh-3.25rem)] w-60 shrink-0 border-r border-line bg-panel lg:block">{body}</aside>
      {open && (
        <div className="fixed inset-0 z-40 lg:hidden">
          <div className="absolute inset-0 bg-black/40" onClick={onClose} />
          <aside className="anim-drawer absolute inset-y-0 left-0 w-72 border-r border-line bg-panel">
            <button type="button" onClick={onClose} aria-label="关闭项目列表" className="absolute top-3 right-3 rounded p-1 text-ink-3 hover:text-ink">
              <X className="size-4" aria-hidden />
            </button>
            {body}
          </aside>
        </div>
      )}
    </>
  );
}

function Page({ route, query }: { route: Route; query: URLSearchParams }) {
  switch (route.name) {
    case "overview":
      return <Overview />;
    case "project":
      return <ProjectPage key={route.id} id={route.id} query={query} />;
    case "projectEdit":
      return <ProjectEditor key={route.id} id={route.id} />;
    case "projectNew":
      return <ProjectEditor key="new" id={null} />;
    case "sources":
      return <SourcesPage />;
    case "sourceNew":
      return <SourceEditor key="new" id={null} />;
    case "sourceEdit":
      return <SourceEditor key={route.id} id={route.id} />;
    case "runs":
      return <RunsPage />;
    case "api":
      return <ApiPage />;
    case "settings":
      return <SettingsPage />;
  }
}
