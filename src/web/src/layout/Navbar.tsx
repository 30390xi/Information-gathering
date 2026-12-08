/**
 * 内容区顶部的导航条：收起 / 展开菜单、面包屑、展示模式、主题切换、退出登录。
 */
import { useState } from "react";
import { ChevronRight, LogOut, Menu, Monitor, Moon, PanelLeftClose, PanelLeftOpen, Presentation, Sun } from "lucide-react";
import { api } from "../lib/api.ts";
import { cx } from "../ui.tsx";
import { enterDisplayMode } from "../pages/Display.tsx";

export type Crumb = { title: string; href?: string };

const iconBtn = "grid size-9 place-items-center rounded-md text-ink-2 transition-colors hover:bg-sunken hover:text-ink";

export function Navbar({
  crumbs,
  collapsed,
  onToggleCollapsed,
  onOpenMobile,
  authRequired,
}: {
  crumbs: Crumb[];
  collapsed: boolean;
  onToggleCollapsed: () => void;
  onOpenMobile: () => void;
  authRequired: boolean;
}) {
  return (
    <header className="sticky top-0 z-20 flex h-13 shrink-0 items-center gap-1 border-b border-line bg-panel px-2 md:px-3 print:hidden">
      <button
        type="button"
        className={`${iconBtn} hidden lg:grid`}
        aria-label={collapsed ? "展开菜单" : "收起菜单"}
        aria-expanded={!collapsed}
        title={collapsed ? "展开菜单 (Ctrl/⌘+B)" : "收起菜单 (Ctrl/⌘+B)"}
        onClick={onToggleCollapsed}
      >
        {collapsed ? <PanelLeftOpen className="size-[18px]" aria-hidden /> : <PanelLeftClose className="size-[18px]" aria-hidden />}
      </button>
      <button type="button" className={`${iconBtn} lg:hidden`} aria-label="打开菜单" onClick={onOpenMobile}>
        <Menu className="size-5" aria-hidden />
      </button>
      <nav aria-label="面包屑" className="ml-1 min-w-0 flex-1">
        <ol className="flex list-none items-center gap-1 overflow-hidden p-0 text-[13px] whitespace-nowrap">
          {crumbs.map((c, i) => {
            const last = i === crumbs.length - 1;
            // 窄屏只留最后两节（例如「九寨沟 › 采集结果」），否则每一节都被截成「舆情…」看不清
            const early = i < crumbs.length - 2;
            const firstShown = i === Math.max(0, crumbs.length - 2);
            return (
              <li key={`${c.title}-${i}`} className={cx("min-w-0 items-center gap-1", early ? "hidden md:flex" : "flex", !last && "shrink-0 md:shrink")}>
                {i > 0 && <ChevronRight className={cx("size-3.5 shrink-0 text-ink-3", firstShown && "hidden md:block")} aria-hidden />}
                {c.href && !last ? (
                  <a href={c.href} className="truncate text-ink-2 no-underline hover:text-ink hover:underline">
                    {c.title}
                  </a>
                ) : (
                  <span className={last ? "truncate font-medium text-ink" : "truncate text-ink-3"} aria-current={last ? "page" : undefined}>
                    {c.title}
                  </span>
                )}
              </li>
            );
          })}
        </ol>
      </nav>
      <button
        type="button"
        className="mr-1 hidden h-9 items-center gap-1.5 rounded-md px-2.5 text-[13px] text-ink-2 transition-colors hover:bg-sunken hover:text-ink md:inline-flex"
        title="隐藏菜单、定时自动刷新，适合会议投屏或副屏常驻"
        onClick={enterDisplayMode}
      >
        <Presentation className="size-4" aria-hidden />
        展示模式
      </button>
      <ThemeToggle />
      {authRequired && (
        <button type="button" aria-label="退出登录" title="退出登录" className={iconBtn} onClick={() => void api.post("/api/auth/logout").finally(() => window.location.reload())}>
          <LogOut className="size-4" aria-hidden />
        </button>
      )}
    </header>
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
      className={iconBtn}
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
