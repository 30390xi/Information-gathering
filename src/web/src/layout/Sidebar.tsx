/**
 * RuoYi 式左侧菜单：深色全高侧栏，多级目录可折叠（箭头指示展开 / 收起），当前页高亮。
 *
 * - 展开模式：目录点击展开 / 收起，展开状态记在本机；当前页面所在的目录自动展开；
 *   收起的子菜单设为 inert，键盘 Tab 不会跳进看不见的链接。
 * - 收起模式（只显示图标）：鼠标移到、键盘聚焦或点按（触屏）目录图标时，在右侧弹出它的子菜单；
 *   移开、焦点离开、点菜单外面或按 Esc 关闭（Esc 后焦点回到图标）。
 * - 手机：从左侧滑出，点菜单后自动关闭。
 */
import { useEffect, useRef, useState } from "react";
import { ChevronDown, LoaderCircle, PanelLeftClose, PanelLeftOpen, X } from "lucide-react";
import { cx } from "../ui.tsx";
import { containsKey, findTrail, type MenuNode } from "./menu.ts";

const OPEN_KEY = "yq_menu_open";

// 深色侧栏上用亮一档的状态色；只是装饰，旁边总有读屏可读的文字
const STATUS_DOT: Record<string, { color: string; text: string }> = {
  alert: { color: "#eb6263", text: "预警" },
  watch: { color: "#f18a59", text: "关注" },
  calm: { color: "#53c556", text: "平稳" },
  off: { color: "#64748b", text: "已停用" },
};

function loadOpen(): Set<string> {
  try {
    const v = JSON.parse(localStorage.getItem(OPEN_KEY) ?? "null") as unknown;
    if (Array.isArray(v)) return new Set(v.map(String));
  } catch {
    /* 用默认值 */
  }
  return new Set(["monitor", "monitor-projects"]);
}

type TreeProps = {
  activeKey: string;
  open: Set<string>;
  toggle: (key: string) => void;
  onNavigate?: () => void;
};

export function Sidebar({
  menu,
  activeKey,
  collapsed,
  onToggleCollapsed,
  mobileOpen,
  onCloseMobile,
}: {
  menu: MenuNode[];
  activeKey: string;
  collapsed: boolean;
  onToggleCollapsed: () => void;
  mobileOpen: boolean;
  onCloseMobile: () => void;
}) {
  const [open, setOpen] = useState<Set<string>>(loadOpen);

  // 当前页面的祖先目录自动展开
  useEffect(() => {
    const trail = findTrail(menu, activeKey);
    if (trail.length < 2) return;
    setOpen((prev) => {
      const missing = trail.slice(0, -1).filter((n) => !prev.has(n.key));
      if (!missing.length) return prev;
      const next = new Set(prev);
      for (const n of missing) next.add(n.key);
      return next;
    });
  }, [activeKey, menu]);

  useEffect(() => {
    localStorage.setItem(OPEN_KEY, JSON.stringify([...open]));
  }, [open]);

  const toggle = (key: string) =>
    setOpen((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  const tree = { activeKey, open, toggle };

  return (
    <>
      <aside
        aria-label="主菜单"
        className={cx("sticky top-0 hidden h-dvh shrink-0 flex-col border-r border-sb-line bg-sb text-sb-text transition-[width] duration-200 lg:flex print:!hidden", collapsed ? "w-14" : "w-56")}
      >
        <Brand collapsed={collapsed} />
        <nav className="no-scrollbar flex-1 overflow-x-hidden overflow-y-auto py-2">{collapsed ? <Rail nodes={menu} {...tree} /> : <Tree nodes={menu} depth={0} {...tree} />}</nav>
        <div className="shrink-0 border-t border-sb-line">
          <button
            type="button"
            onClick={onToggleCollapsed}
            aria-label={collapsed ? "展开菜单" : "收起菜单"}
            aria-expanded={!collapsed}
            title={collapsed ? "展开菜单 (Ctrl/⌘+B)" : "收起菜单 (Ctrl/⌘+B)"}
            className={cx(
              "flex h-11 w-full items-center text-[13px] text-sb-muted transition-colors hover:bg-sb-hover hover:text-white",
              collapsed ? "justify-center px-0" : "gap-2.5 px-4",
            )}
          >
            {collapsed ? <PanelLeftOpen className="size-[18px] shrink-0" aria-hidden /> : <PanelLeftClose className="size-4 shrink-0" aria-hidden />}
            {!collapsed && (
              <>
                <span className="truncate">收起菜单</span>
                <span className="ml-auto font-mono text-[11px] text-sb-muted/75">v{__APP_VERSION__}</span>
              </>
            )}
          </button>
        </div>
      </aside>
      {mobileOpen && (
        <div className="fixed inset-0 z-40 lg:hidden">
          <div className="absolute inset-0 bg-black/45" onClick={onCloseMobile} />
          <aside aria-label="主菜单" className="anim-drawer absolute inset-y-0 left-0 flex w-64 flex-col bg-sb text-sb-text">
            <div className="relative">
              <Brand collapsed={false} />
              <button type="button" onClick={onCloseMobile} aria-label="关闭菜单" className="absolute top-3 right-2 rounded p-1.5 text-sb-muted hover:bg-sb-hover hover:text-white">
                <X className="size-4" aria-hidden />
              </button>
            </div>
            <nav className="no-scrollbar flex-1 overflow-y-auto py-2">
              <Tree nodes={menu} depth={0} {...tree} onNavigate={onCloseMobile} />
            </nav>
            <div className="shrink-0 border-t border-sb-line px-4 py-2.5 font-mono text-[11px] text-sb-muted/75">v{__APP_VERSION__}</div>
          </aside>
        </div>
      )}
    </>
  );
}

/** 侧栏顶部的标识：一块小牌子上的口碑波形 */
export function SignMark({ className = "size-7" }: { className?: string }) {
  return (
    <svg viewBox="0 0 28 28" className={cx("shrink-0", className)} aria-hidden>
      <rect width="28" height="28" rx="6" fill="#ffffff" />
      <g fill="#1d7fb3">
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

function Brand({ collapsed }: { collapsed: boolean }) {
  return (
    <a href="#/" className={cx("flex h-13 shrink-0 items-center gap-2.5 border-b border-sb-line no-underline", collapsed ? "justify-center px-0" : "px-4")} title={`舆情监测 v${__APP_VERSION__}`}>
      <SignMark />
      {!collapsed && <span className="truncate text-[16px] font-bold tracking-wide text-white">舆情监测</span>}
    </a>
  );
}

function StatusDot({ status }: { status: string }) {
  const s = STATUS_DOT[status] ?? STATUS_DOT.off!;
  return (
    <span className="grid size-4 shrink-0 place-items-center">
      <span aria-hidden className="size-2 rounded-full" style={{ background: s.color }} />
      <span className="sr-only">{s.text}：</span>
    </span>
  );
}

function Tree({ nodes, depth, ...props }: TreeProps & { nodes: MenuNode[]; depth: number }) {
  return (
    <ul className={cx("list-none p-0", depth === 0 ? "space-y-1" : "space-y-0.5")}>
      {nodes.map((n) => (
        <Node key={n.key} node={n} depth={depth} {...props} />
      ))}
    </ul>
  );
}

function Node({ node, depth, activeKey, open, toggle, onNavigate }: TreeProps & { node: MenuNode; depth: number }) {
  const Icon = node.icon;
  // 按层级阶梯式缩进：在 mx-2 胶囊内部，一级 10px、二级 26px、三级 42px
  const pad = { paddingLeft: 10 + depth * 16 };
  // 子菜单竖向层级引导线：对齐父级图标中心
  const guideLeft = 18 + depth * 16;

  if (node.children) {
    const isOpen = open.has(node.key);
    const inside = containsKey(node, activeKey);
    const isTop = depth === 0;
    return (
      <li className={cx(isTop && isOpen && "pb-1")}>
        <div className="px-2">
          <button
            type="button"
            aria-expanded={isOpen}
            onClick={() => toggle(node.key)}
            style={pad}
            className={cx(
              "group relative flex w-full items-center gap-2.5 rounded-md pr-2.5 text-left transition-colors",
              isTop ? "h-10 text-[14px] font-medium tracking-[0.01em]" : "h-9 text-[13px] font-medium",
              inside
                ? "text-white hover:bg-sb-hover/80"
                : isOpen
                  ? isTop
                    ? "text-white hover:bg-sb-hover/80"
                    : "text-sb-text hover:bg-sb-hover/80"
                  : isTop
                    ? "text-sb-text hover:bg-sb-hover/80 hover:text-white"
                    : "text-sb-text-2 hover:bg-sb-hover/80 hover:text-white",
            )}
          >
            {Icon ? (
              <Icon
                className={cx(
                  "shrink-0 transition-colors",
                  isTop ? "size-[17px]" : "size-[15px]",
                  inside ? "text-sb-active" : isOpen ? "text-sb-text-2" : "text-sb-muted group-hover:text-sb-text-2",
                )}
                aria-hidden
              />
            ) : (
              <span className={cx("shrink-0", isTop ? "size-[17px]" : "size-[15px]")} />
            )}
            <span className="min-w-0 flex-1 truncate">{node.title}</span>
            <ChevronDown
              className={cx(
                "size-3.5 shrink-0 transition-transform duration-200",
                inside || isOpen ? "text-sb-text-3" : "text-sb-muted/80 group-hover:text-sb-text-3",
                !isOpen && "-rotate-90",
              )}
              aria-hidden
            />
          </button>
        </div>
        <div className={cx("grid transition-[grid-template-rows] duration-200", isOpen ? "grid-rows-[1fr]" : "grid-rows-[0fr]")} inert={!isOpen}>
          <div className={cx("relative overflow-hidden", isTop && "mt-0.5 bg-sb-sub/85 py-1")}>
            <span aria-hidden className="pointer-events-none absolute top-1 bottom-1 w-px bg-sb-guide" style={{ left: guideLeft }} />
            <Tree nodes={node.children} depth={depth + 1} activeKey={activeKey} open={open} toggle={toggle} onNavigate={onNavigate} />
          </div>
        </div>
      </li>
    );
  }

  const active = node.key === activeKey;
  const isTop = depth === 0;
  const isDeep = depth >= 2;
  return (
    <li className="px-2">
      <a
        href={`#${node.path}`}
        aria-current={active ? "page" : undefined}
        onClick={onNavigate}
        style={pad}
        className={cx(
          "group relative flex items-center gap-2.5 rounded-md pr-2.5 no-underline transition-colors",
          isTop ? "h-10 text-[14px] font-medium tracking-[0.01em]" : isDeep ? "h-8.5 text-[13px]" : "h-9 text-[13.5px]",
          active
            ? "bg-sb-active-bg font-medium text-sb-active"
            : node.dim
              ? "text-sb-muted hover:bg-sb-hover/70 hover:text-sb-text-2"
              : isTop
                ? "text-sb-text hover:bg-sb-hover/80 hover:text-white"
                : isDeep
                  ? "text-sb-text-3 hover:bg-sb-hover/75 hover:text-sb-text"
                  : "text-sb-text-2 hover:bg-sb-hover/80 hover:text-white",
        )}
      >
        {active && <span aria-hidden className="absolute inset-y-1.5 left-0 w-[3px] rounded-r-full bg-sb-active" />}
        {node.status ? (
          <StatusDot status={node.status} />
        ) : Icon ? (
          <Icon
            className={cx(
              "shrink-0 transition-colors",
              isTop ? "size-[17px]" : isDeep ? "size-3.5" : "size-[15px]",
              active ? "text-sb-active" : "text-sb-muted group-hover:text-sb-text-2",
            )}
            aria-hidden
          />
        ) : (
          <span className={cx("shrink-0", isTop ? "size-[17px]" : isDeep ? "size-3.5" : "size-[15px]")} />
        )}
        <span className="min-w-0 flex-1 truncate">{node.title}</span>
        {node.running ? (
          <LoaderCircle className="size-3.5 shrink-0 animate-spin text-sb-active" aria-label="采集中" />
        ) : node.badge ? (
          <span
            className={cx(
              "tnum shrink-0 rounded-full px-1.5 text-[11px] leading-[18px]",
              active ? "bg-sky-400/20 text-sb-active" : "bg-white/10 text-sb-text-2",
            )}
            title={`${node.badge} 条未读`}
          >
            {node.badge > 99 ? "99+" : node.badge}
          </span>
        ) : null}
      </a>
    </li>
  );
}

/** 收起模式：只显示一级图标，目录在右侧弹出子菜单 */
function Rail({ nodes, ...props }: TreeProps & { nodes: MenuNode[] }) {
  const [fly, setFly] = useState<{ key: string; top: number } | null>(null);
  const timer = useRef<number | undefined>(undefined);
  const listRef = useRef<HTMLUListElement>(null);
  const refocusing = useRef(false); // 按 Esc 把焦点还给图标时，不要因为聚焦又弹出来

  const show = (key: string, el: HTMLElement) => {
    window.clearTimeout(timer.current);
    const top = el.getBoundingClientRect().top;
    setFly({ key, top: Math.max(8, Math.min(top, window.innerHeight - 160)) });
  };
  const hideSoon = () => {
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setFly(null), 160);
  };
  useEffect(() => () => window.clearTimeout(timer.current), []);
  // 触屏没有「移开」：点菜单外面任意位置关闭
  useEffect(() => {
    if (!fly) return;
    const onDown = (e: PointerEvent) => {
      if (!listRef.current?.contains(e.target as Node)) setFly(null);
    };
    document.addEventListener("pointerdown", onDown);
    return () => document.removeEventListener("pointerdown", onDown);
  }, [fly]);

  return (
    <ul ref={listRef} className="list-none space-y-1 p-0">
      {nodes.map((n) => {
        const Icon = n.icon;
        const inside = containsKey(n, props.activeKey);
        const itemClass = cx(
          "relative grid h-10 w-full place-items-center rounded-md transition-colors",
          inside ? "bg-sb-active-bg text-sb-active" : "text-sb-muted hover:bg-sb-hover/80 hover:text-white",
        );
        return (
          <li
            key={n.key}
            className="px-1.5"
            // 只认真正的鼠标悬停：触屏点按后浏览器会补发一串模拟鼠标事件（包括移回原光标处的 mouseout），
            // 用 mouse 事件的话浮层刚打开就被关掉。触屏靠点按打开、点外面关闭。
            onPointerEnter={(e) => {
              if (e.pointerType !== "mouse") return;
              if (n.children) show(n.key, e.currentTarget);
              else setFly(null);
            }}
            onPointerLeave={(e) => e.pointerType === "mouse" && hideSoon()}
            onBlur={(e) => {
              // 焦点移出这一项（Tab 出浮层、点到页面别处）就收起；移到下一个图标时那边会立刻重新弹出
              if (!e.currentTarget.contains(e.relatedTarget as Node | null)) hideSoon();
            }}
            onKeyDown={(e) => {
              if (e.key !== "Escape" || fly?.key !== n.key) return;
              e.stopPropagation();
              setFly(null);
              refocusing.current = true;
              e.currentTarget.querySelector<HTMLButtonElement>("button")?.focus();
              refocusing.current = false;
            }}
          >
            {n.children ? (
              <button
                type="button"
                aria-label={n.title}
                aria-haspopup="true"
                aria-expanded={fly?.key === n.key}
                title={n.title}
                className={itemClass}
                onFocus={(e) => !refocusing.current && show(n.key, e.currentTarget)}
                // 只打开不切换：鼠标移入、按下聚焦都已打开过，点击若再切换就会把它关掉（触屏上永远打不开）
                onClick={(e) => show(n.key, e.currentTarget)}
              >
                {inside && <span aria-hidden className="absolute inset-y-1 left-0 w-[3px] rounded-r bg-sb-active" />}
                {Icon && <Icon className="size-[18px]" aria-hidden />}
              </button>
            ) : (
              <a href={`#${n.path}`} aria-label={n.title} title={n.title} aria-current={n.key === props.activeKey ? "page" : undefined} className={itemClass}>
                {inside && <span aria-hidden className="absolute inset-y-1 left-0 w-[3px] rounded-r bg-sb-active" />}
                {Icon && <Icon className="size-[18px]" aria-hidden />}
              </a>
            )}
            {n.children && fly?.key === n.key && (
              <div
                className="no-scrollbar anim-fade fixed left-14 z-50 w-60 overflow-y-auto rounded-r-lg border border-sb-line bg-sb pb-1.5 shadow-xl"
                style={{ top: fly.top, maxHeight: `calc(100dvh - ${fly.top + 8}px)` }}
              >
                <p className="mb-1 border-b border-sb-line px-4 py-2 text-[12px] font-medium tracking-wide text-sb-text-2">{n.title}</p>
                <Tree nodes={n.children} depth={0} {...props} onNavigate={() => setFly(null)} />
              </div>
            )}
          </li>
        );
      })}
    </ul>
  );
}
