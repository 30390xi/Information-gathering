/**
 * 展示模式：会议投屏、办公室副屏常驻。
 *
 * 不显示左侧菜单和管理按钮，按设定的间隔（1–5 分钟）自动刷新；鼠标 3 秒不动，工具条和指针自动隐藏。
 * 内容：今日声量、今日差评与高风险、今日情感占比、整体口碑波形；各项目卡片（今日声量与情感、近 N 天口碑波形）；
 * 最新负面动态（超出高度时缓慢向上滚动，鼠标移上去暂停）。项目多、一屏放不下时每 15 秒自动翻页。
 *
 * 地址 #/display?refresh=2&days=14&projects=1,3&theme=dark&title=…（没写的沿用本机上次的设置），
 * 复制到副屏电脑的浏览器打开即可常驻；服务升级重启后页面会自动整页刷新，换上新版本。
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { CircleCheck, Maximize, Minimize, RefreshCw, SlidersHorizontal, TriangleAlert, X } from "lucide-react";
import { DISPLAY_DAYS, DISPLAY_REFRESH_MINUTES, type DailyBucket, type DisplayProject, type DisplayResponse, type MentionView, type ProjectView } from "../../../shared/types.ts";
import { api } from "../lib/api.ts";
import { copyText } from "../lib/clipboard.ts";
import { useApi, useMediaQuery, useNow, useSize } from "../lib/hooks.ts";
import { fmtAgo, fmtClock, fmtDay, fmtNum, pct } from "../lib/format.ts";
import { navigate, replaceQuery, useQueryNavigation } from "../lib/router.ts";
import { FILL, ON_FILL, Waveform } from "../charts.tsx";
import { Button, Dialog, Field, RISK_META, Segmented, Spinner, STATUS_META, TONE_TEXT, cx, statusFromWeek, useToast, type ProjectStatus, type Tone } from "../ui.tsx";

/* ------------------------------------------------------------------ *
 * 进入 / 退出
 * ------------------------------------------------------------------ */

const RETURN_KEY = "yq_display_return";

/** 一键进入展示模式：记住当前页面（退出时回到这里），顺便请求全屏（只能在点击时请求；浏览器不支持或拒绝也照常进入） */
export function enterDisplayMode(): void {
  if (!window.location.hash.startsWith("#/display")) sessionStorage.setItem(RETURN_KEY, window.location.hash || "#/");
  document.documentElement.requestFullscreen?.().catch(() => undefined);
  navigate("/display");
}

function exitDisplayMode(): void {
  if (document.fullscreenElement) document.exitFullscreen().catch(() => undefined);
  const back = sessionStorage.getItem(RETURN_KEY);
  sessionStorage.removeItem(RETURN_KEY);
  navigate(back && !back.startsWith("#/display") ? back : "/");
}

/* ------------------------------------------------------------------ *
 * 设置：存在本机，地址里的参数优先（副屏用固定的地址打开）
 * ------------------------------------------------------------------ */

type Theme = "dark" | "light" | "auto";
type Settings = { refresh: number; days: number; projects: number[] | null; theme: Theme; title: string };

const DEFAULTS: Settings = { refresh: 2, days: 14, projects: null, theme: "dark", title: "" };
const STORE_KEY = "yq_display";
const DEFAULT_TITLE = "舆情实时看板";
const TITLE_MAX = 30;
const PAGE_SECONDS = 15;
const THEME_TEXT: Record<Theme, string> = { dark: "深色", light: "浅色", auto: "跟随系统" };

function normalize(raw: Partial<Record<keyof Settings, unknown>>): Settings {
  const refresh = Number(raw.refresh);
  const days = Number(raw.days);
  const list = Array.isArray(raw.projects) ? raw.projects : typeof raw.projects === "string" ? raw.projects.split(",") : [];
  const projects = [...new Set(list.map(Number).filter((n) => Number.isInteger(n) && n > 0))];
  return {
    refresh: (DISPLAY_REFRESH_MINUTES as readonly number[]).includes(refresh) ? refresh : DEFAULTS.refresh,
    days: (DISPLAY_DAYS as readonly number[]).includes(days) ? days : DEFAULTS.days,
    projects: projects.length ? projects : null,
    theme: raw.theme === "dark" || raw.theme === "light" || raw.theme === "auto" ? raw.theme : DEFAULTS.theme,
    title: typeof raw.title === "string" ? raw.title.trim().slice(0, TITLE_MAX) : "",
  };
}

function loadSettings(query: URLSearchParams): Settings {
  let saved: Partial<Settings> = {};
  try {
    saved = JSON.parse(localStorage.getItem(STORE_KEY) ?? "{}") as Partial<Settings>;
  } catch {
    /* 设置损坏就用默认值 */
  }
  const fromUrl: Partial<Record<keyof Settings, string>> = {};
  for (const k of ["refresh", "days", "projects", "theme", "title"] as const) {
    const v = query.get(k);
    if (v !== null) fromUrl[k] = v;
  }
  return normalize({ ...saved, ...fromUrl });
}

/** 地址里只写和默认值不同的设置 */
function settingsParams(s: Settings): Record<string, string | null> {
  return {
    refresh: s.refresh !== DEFAULTS.refresh ? String(s.refresh) : null,
    days: s.days !== DEFAULTS.days ? String(s.days) : null,
    projects: s.projects ? s.projects.join(",") : null,
    theme: s.theme !== DEFAULTS.theme ? s.theme : null,
    title: s.title || null,
  };
}

function displayLink(s: Settings): string {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(settingsParams(s))) if (v) q.set(k, v);
  const qs = q.toString();
  return `${window.location.origin}${window.location.pathname}#/display${qs ? `?${qs}` : ""}`;
}

/* ------------------------------------------------------------------ *
 * 数据：按间隔刷新，出错保留上次的数据并 30 秒后重试，服务重启过就整页刷新
 * ------------------------------------------------------------------ */

type Board = {
  data: DisplayResponse | null;
  error: string | null;
  loading: boolean;
  /** 上次取到数据的时间（毫秒） */
  updatedAt: number | null;
  /** 本轮开始等待的时间和下次刷新的时间（毫秒），画倒计时进度线用 */
  waitFrom: number | null;
  nextAt: number | null;
};

function useBoard(settings: Settings): Board & { reload: () => void } {
  const path = `/api/display?days=${settings.days}${settings.projects ? `&projects=${settings.projects.join(",")}` : ""}`;
  const intervalMs = settings.refresh * 60_000;
  const [state, setState] = useState<Board>({ data: null, error: null, loading: true, updatedAt: null, waitFrom: null, nextAt: null });
  const startedAt = useRef<string | null>(null);
  const seq = useRef(0);
  const timer = useRef<number | undefined>(undefined);
  const nextAt = useRef(0);

  const load = useCallback(async () => {
    const my = ++seq.current;
    window.clearTimeout(timer.current);
    setState((s) => ({ ...s, loading: true }));
    let data: DisplayResponse | null = null;
    let error: string | null = null;
    try {
      data = await api.get<DisplayResponse>(path);
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }
    if (my !== seq.current) return; // 设置改了，这次的结果作废
    if (data && startedAt.current && data.startedAt !== startedAt.current) {
      // 服务升级或重启过：整页刷新，换上新版本的页面（能取到数据说明服务已经起来了）
      window.location.reload();
      return;
    }
    if (data) startedAt.current = data.startedAt;
    // 出错时 30 秒后重试（网络恢复、服务重启完能尽快接上），正常按设定的间隔
    const wait = data ? intervalMs : Math.min(30_000, intervalMs);
    const now = Date.now();
    nextAt.current = now + wait;
    setState((s) => ({ data: data ?? s.data, error, loading: false, updatedAt: data ? now : s.updatedAt, waitFrom: now, nextAt: now + wait }));
    timer.current = window.setTimeout(() => void load(), wait);
  }, [path, intervalMs]);

  useEffect(() => {
    void load();
    return () => {
      seq.current += 1;
      window.clearTimeout(timer.current);
    };
  }, [load]);

  // 从后台切回来（电脑睡眠唤醒、切换标签页）时，过了刷新时间就马上取一次
  useEffect(() => {
    const on = () => {
      if (document.visibilityState === "visible" && Date.now() >= nextAt.current) void load();
    };
    document.addEventListener("visibilitychange", on);
    return () => document.removeEventListener("visibilitychange", on);
  }, [load]);

  const reload = useCallback(() => void load(), [load]);
  return { ...state, reload };
}

/* ------------------------------------------------------------------ *
 * 屏幕相关：全屏、防休眠、鼠标闲置、配色
 * ------------------------------------------------------------------ */

function useFullscreen(): [boolean, () => void] {
  const [on, setOn] = useState(() => Boolean(document.fullscreenElement));
  useEffect(() => {
    const f = () => setOn(Boolean(document.fullscreenElement));
    document.addEventListener("fullscreenchange", f);
    return () => document.removeEventListener("fullscreenchange", f);
  }, []);
  const toggle = useCallback(() => {
    if (document.fullscreenElement) document.exitFullscreen().catch(() => undefined);
    else document.documentElement.requestFullscreen?.().catch(() => undefined);
  }, []);
  return [on, toggle];
}

/** 展示期间不让屏幕自动休眠。浏览器只在 https 或本机地址下提供，内网 http 访问时屏幕按系统设置休眠 */
function useWakeLock(): void {
  useEffect(() => {
    let lock: WakeLockSentinel | null = null;
    let done = false;
    const acquire = async () => {
      if (!("wakeLock" in navigator) || document.visibilityState !== "visible") return;
      try {
        const l = await navigator.wakeLock.request("screen");
        if (done) void l.release();
        else lock = l;
      } catch {
        /* 不支持或被拒绝 */
      }
    };
    // 切到后台时浏览器会自动释放，回来要重新申请
    const onVis = () => {
      if (document.visibilityState === "visible") void acquire();
    };
    void acquire();
    document.addEventListener("visibilitychange", onVis);
    return () => {
      done = true;
      document.removeEventListener("visibilitychange", onVis);
      void lock?.release().catch(() => undefined);
    };
  }, []);
}

function useIdle(ms: number): boolean {
  const [idle, setIdle] = useState(false);
  useEffect(() => {
    let t = 0;
    const wake = () => {
      setIdle(false);
      window.clearTimeout(t);
      t = window.setTimeout(() => setIdle(true), ms);
    };
    const events = ["pointermove", "pointerdown", "keydown", "wheel"] as const;
    wake();
    for (const e of events) window.addEventListener(e, wake, { passive: true });
    return () => {
      window.clearTimeout(t);
      for (const e of events) window.removeEventListener(e, wake);
    };
  }, [ms]);
  return idle;
}

/** 展示模式单独的配色（默认深色），退出后恢复后台原来的主题 */
function useDisplayTheme(theme: Theme): void {
  useEffect(() => {
    const root = document.documentElement;
    if (theme === "auto") delete root.dataset.theme;
    else root.dataset.theme = theme;
    return () => {
      const saved = localStorage.getItem("yq_theme");
      if (saved === "light" || saved === "dark") root.dataset.theme = saved;
      else delete root.dataset.theme;
    };
  }, [theme]);
}

/** 展示区的字号（随屏幕大小缩放，见 styles.css 的 .display-root），图表的柱宽、卡片的最小尺寸按它算 */
const EmContext = createContext(16);

/* ------------------------------------------------------------------ *
 * 页面
 * ------------------------------------------------------------------ */

export function DisplayMode({ query }: { query: URLSearchParams }) {
  const [settings, setSettings] = useState(() => loadSettings(query));
  const board = useBoard(settings);
  const reduced = useMediaQuery("(prefers-reduced-motion: reduce)");
  const [settingsOpen, setSettingsOpen] = useState(false);
  const idle = useIdle(3000);
  const [fullscreen, toggleFullscreen] = useFullscreen();
  const rootRef = useRef<HTMLDivElement | null>(null);
  const [em, setEm] = useState(16);
  useWakeLock();
  useDisplayTheme(settings.theme);

  const update = useCallback((patch: Partial<Settings>) => setSettings((s) => normalize({ ...s, ...patch })), []);
  // 停在展示模式时地址变了（比如粘贴了另一个展示链接）：按新地址重新读设置
  useQueryNavigation(query, (q) => setSettings(loadSettings(q)));
  useEffect(() => {
    localStorage.setItem(STORE_KEY, JSON.stringify(settings));
    replaceQuery(settingsParams(settings));
  }, [settings]);

  useEffect(() => {
    document.title = `${settings.title || DEFAULT_TITLE} · 展示模式`;
  }, [settings.title]);

  useEffect(() => {
    const read = () => rootRef.current && setEm(parseFloat(getComputedStyle(rootRef.current).fontSize) || 16);
    read();
    window.addEventListener("resize", read);
    return () => window.removeEventListener("resize", read);
  }, []);

  // 快捷键：Esc 退出、F 全屏、R 立即刷新
  const reload = board.reload;
  useEffect(() => {
    let fullscreenLeftAt = 0;
    const onFs = () => {
      if (!document.fullscreenElement) fullscreenLeftAt = Date.now();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey || document.querySelector("dialog[open]")) return;
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA") return;
      if (e.key === "Escape") {
        // 全屏时按 Esc 是浏览器退出全屏，紧跟着收到的这次按键不算退出展示模式
        if (!document.fullscreenElement && Date.now() - fullscreenLeftAt > 600) exitDisplayMode();
      } else if (e.key === "f" || e.key === "F") toggleFullscreen();
      else if (e.key === "r" || e.key === "R") reload();
    };
    document.addEventListener("fullscreenchange", onFs);
    window.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("fullscreenchange", onFs);
      window.removeEventListener("keydown", onKey);
    };
  }, [reload, toggleFullscreen]);

  const data = board.data;
  const title = settings.title || DEFAULT_TITLE;
  return (
    <EmContext.Provider value={em}>
      <div ref={rootRef} className={cx("display-root fixed inset-0 z-40 flex flex-col overflow-hidden bg-page text-ink", idle && !settingsOpen && "cursor-none")}>
        {!reduced && board.waitFrom && board.nextAt && (
          <div
            key={board.waitFrom}
            aria-hidden
            className="anim-progress pointer-events-none absolute inset-x-0 top-0 h-[2px] origin-left bg-btn/50"
            style={{ animationDuration: `${board.nextAt - board.waitFrom}ms` }}
          />
        )}
        <Header title={title} data={data} board={board} refresh={settings.refresh} reduced={reduced} />
        {!data ? (
          <div className="grid flex-1 place-items-center">
            {board.error ? (
              <div className="text-center">
                <TriangleAlert className="mx-auto size-[2.5em] text-high" aria-hidden />
                <p className="mt-[0.6em] text-[1.25em] font-semibold">数据加载失败</p>
                <p className="mt-[0.3em] text-ink-2">{board.error}，稍后自动重试</p>
                <div className="mt-[1.2em] flex justify-center gap-2">
                  <Button onClick={reload}>重试</Button>
                  <Button onClick={exitDisplayMode}>退出展示</Button>
                </div>
              </div>
            ) : (
              <Spinner />
            )}
          </div>
        ) : !data.projects.length ? (
          <div className="grid flex-1 place-items-center text-center">
            <div>
              <p className="text-[1.5em] font-semibold">{settings.projects ? "选中的项目都已停用或删除" : "还没有启用的监测项目"}</p>
              <div className="mt-[1.2em] flex justify-center gap-2">
                {settings.projects && <Button onClick={() => update({ projects: null })}>改为展示全部项目</Button>}
                <Button onClick={exitDisplayMode}>退出展示</Button>
              </div>
            </div>
          </div>
        ) : (
          <>
            <KpiRow data={data} />
            <div className="flex min-h-0 flex-1 gap-[1em] px-[1.5em] pt-[1em] pb-[1.25em] portrait:flex-col">
              <ProjectGrid projects={data.projects} days={data.days} reduced={reduced} />
              <NegativeFeed items={data.latestNegative} reduced={reduced} />
            </div>
          </>
        )}
        <Toolbar
          visible={!idle || settingsOpen}
          refresh={settings.refresh}
          onRefreshChange={(refresh) => update({ refresh })}
          loading={board.loading}
          onReload={reload}
          onSettings={() => setSettingsOpen(true)}
          fullscreen={fullscreen}
          onToggleFullscreen={toggleFullscreen}
        />
        <SettingsDialog open={settingsOpen} onClose={() => setSettingsOpen(false)} settings={settings} onChange={update} />
      </div>
    </EmContext.Provider>
  );
}

/* ------------------------------------------------------------------ *
 * 顶部：标题、时钟、刷新状态
 * ------------------------------------------------------------------ */

const TZ = "Asia/Shanghai";
const DATE_FMT = new Intl.DateTimeFormat("zh-CN", { timeZone: TZ, month: "long", day: "numeric" });
const WEEKDAY_FMT = new Intl.DateTimeFormat("zh-CN", { timeZone: TZ, weekday: "long" });
const TIME_FMT = new Intl.DateTimeFormat("zh-CN", { timeZone: TZ, hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });

function Header({ title, data, board, refresh, reduced }: { title: string; data: DisplayResponse | null; board: Board; refresh: number; reduced: boolean }) {
  const attention = data ? data.projects.filter((p) => statusFromWeek(true, p.week) !== "calm").length : 0;
  return (
    <header className="flex flex-wrap items-end justify-between gap-x-[2em] gap-y-[0.5em] px-[1.5em] pt-[1em]">
      <div className="min-w-0">
        <h1 className="truncate text-[1.875em] leading-tight font-bold">{title}</h1>
        <p className="mt-[0.2em] text-[0.9375em] text-ink-2">
          {data ? (
            <>
              监测 <b className="num font-semibold text-ink">{data.projects.length}</b> 个项目
              {attention > 0 ? (
                <>
                  ，近 7 天有差评的 <b className="num font-semibold text-ink">{attention}</b> 个
                </>
              ) : (
                "，近 7 天都没有差评"
              )}
            </>
          ) : (
            "正在加载…"
          )}
        </p>
      </div>
      <div className="flex items-end gap-[2em]">
        <RefreshStatus board={board} refresh={refresh} reduced={reduced} />
        <Clock />
      </div>
    </header>
  );
}

function Clock() {
  const now = new Date(useNow(1000));
  return (
    <div className="text-right leading-tight">
      <p className="text-[0.9375em] text-ink-2">
        {DATE_FMT.format(now)} {WEEKDAY_FMT.format(now)}
      </p>
      <p className="tnum text-[2em] font-semibold tracking-wide">{TIME_FMT.format(now)}</p>
    </div>
  );
}

function RefreshStatus({ board, refresh, reduced }: { board: Board; refresh: number; reduced: boolean }) {
  const failed = Boolean(board.error);
  const updated = board.updatedAt ? fmtClock(new Date(board.updatedAt).toISOString()) : null;
  return (
    <p className="mb-[0.35em] flex items-center gap-[0.5em] text-[0.875em] text-ink-2" role="status">
      <span aria-hidden className={cx("inline-block size-[0.6em] rounded-full", failed ? "bg-mid" : "bg-ok", !reduced && !failed && "anim-pulse")} />
      {failed ? (
        <span>
          更新失败，稍后自动重试{updated && `（数据停在 ${updated}）`}
        </span>
      ) : (
        <span>
          每 {refresh} 分钟自动刷新{updated && ` · ${updated} 更新`}
        </span>
      )}
    </p>
  );
}

/* ------------------------------------------------------------------ *
 * 今日概况（全部展示中的项目合计）
 * ------------------------------------------------------------------ */

type Counts = Pick<DailyBucket, "positive" | "neutral" | "negative" | "pending">;
const SHARE_TONES = ["positive", "neutral", "negative", "pending"] as const;
const EMPTY_DAY: DailyBucket = { day: "", positive: 0, neutral: 0, negative: 0, pending: 0 };
const totalOf = (c: Counts) => c.positive + c.neutral + c.negative + c.pending;

function sumDaily(projects: DisplayProject[]): DailyBucket[] {
  const first = projects[0]?.daily ?? [];
  return first.map((d, i) => {
    const out = { ...EMPTY_DAY, day: d.day };
    for (const p of projects) {
      const b = p.daily[i];
      if (!b) continue;
      out.positive += b.positive;
      out.neutral += b.neutral;
      out.negative += b.negative;
      out.pending += b.pending;
    }
    return out;
  });
}

function KpiRow({ data }: { data: DisplayResponse }) {
  const daily = useMemo(() => sumDaily(data.projects), [data.projects]);
  const today = daily[daily.length - 1] ?? EMPTY_DAY;
  const yesterday = daily[daily.length - 2] ?? EMPTY_DAY;
  const highRisk = data.projects.reduce((n, p) => n + p.todayHighRisk, 0);
  return (
    <section aria-label="今日概况" className="grid grid-cols-2 gap-[1em] px-[1.5em] pt-[1em] xl:grid-cols-[minmax(12em,0.8fr)_minmax(12em,0.8fr)_minmax(0,1.5fr)_minmax(0,1.3fr)]">
      <Tile label="今日声量" hint="今天发布、已收录的相关舆情（按北京时间，不含判为不相关的）；每轮采集后增加">
        <p className="leading-none whitespace-nowrap">
          <span className="num text-[3.5em] font-semibold tracking-tight">{fmtNum(totalOf(today))}</span>
          <span className="ml-[0.3em] text-[1.125em] text-ink-2">条</span>
        </p>
        <p className="mt-[0.6em] text-[0.875em] text-ink-2">
          昨日全天 <b className="num font-semibold text-ink">{fmtNum(totalOf(yesterday))}</b> 条
        </p>
      </Tile>
      <Tile label="今日差评">
        <p className="flex items-baseline gap-[0.35em] leading-none whitespace-nowrap">
          <Swatch tone="negative" size="0.8em" />
          <span className="num text-[2.5em] font-semibold">{fmtNum(today.negative)}</span>
          <span className="text-[1.125em] text-ink-2">条</span>
        </p>
        <p className="mt-[0.8em] flex flex-wrap gap-x-[1.2em] gap-y-[0.2em] text-[0.875em] text-ink-2">
          <span className="inline-flex items-center gap-[0.3em]">
            <TriangleAlert className={cx("size-[1.1em]", highRisk ? "text-high" : "text-ink-3")} aria-hidden />
            高风险 <b className="num font-semibold text-ink">{fmtNum(highRisk)}</b>
          </span>
          <span>
            昨日差评 <b className="num font-semibold text-ink">{fmtNum(yesterday.negative)}</b>
          </span>
        </p>
      </Tile>
      <Tile label="今日情感占比">
        <TallShareBar counts={today} />
        <ul className="mt-[0.75em] flex list-none flex-wrap gap-x-[1.2em] gap-y-[0.25em] p-0 text-[0.875em] text-ink-2">
          {SHARE_TONES.map((t) => (
            <li key={t} className="inline-flex items-center gap-[0.4em] whitespace-nowrap">
              <Swatch tone={t} />
              {TONE_TEXT[t]}
              <b className="num font-semibold text-ink">{fmtNum(today[t])}</b>
            </li>
          ))}
        </ul>
      </Tile>
      <Tile label={`近 ${data.days} 天整体口碑`} hint="每天一根柱：好评向上、差评向下，中评和待研判居中">
        <SizedWaveform daily={daily} label={`全部项目近 ${data.days} 天口碑`} className="min-h-[3em] flex-1" />
        <DayAxis daily={daily} />
      </Tile>
    </section>
  );
}

function Tile({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col rounded-[0.75em] border border-line bg-panel px-[1.25em] pt-[0.75em] pb-[0.85em]" title={hint}>
      <h2 className="mb-[0.45em] text-[0.9375em] font-medium text-ink-2">{label}</h2>
      {children}
    </div>
  );
}

function Swatch({ tone, size = "0.7em" }: { tone: Tone; size?: string }) {
  return <span aria-hidden className="inline-block shrink-0 rounded-[0.2em]" style={{ width: size, height: size, background: FILL[tone] }} />;
}

/** 高分段条：一个整体分成几块，放得下才在块里印百分比；块上的字按色块亮度取白字或深字 */
function TallShareBar({ counts }: { counts: Counts }) {
  const em = useContext(EmContext);
  const [ref, { width }] = useSize<HTMLDivElement>();
  const total = totalOf(counts);
  const parts = SHARE_TONES.map((t) => ({ tone: t, value: counts[t] })).filter((p) => p.value > 0);
  const gaps = Math.max(0, parts.length - 1) * 2;
  const label = SHARE_TONES.map((t) => `${TONE_TEXT[t]} ${counts[t]} 条（${pct(counts[t], total)}）`).join("，");
  return (
    <div ref={ref} role="img" aria-label={total ? `今日情感占比：${label}` : "今天还没有舆情"} className="flex h-[1.75em] w-full">
      {total === 0 ? (
        <div className="grid h-full w-full place-items-center rounded-[0.25em] bg-sunken text-[0.8125em] text-ink-3">今天还没有舆情</div>
      ) : (
        parts.map((p, i) => {
          const w = ((width - gaps) * p.value) / total;
          const text = pct(p.value, total);
          const fits = w >= (text.length * 0.6 + 1) * em * 0.875;
          return (
            <div
              key={p.tone}
              title={`${TONE_TEXT[p.tone]} ${p.value} 条（${text}）`}
              className={cx("num flex h-full min-w-[3px] items-center overflow-visible rounded-[0.25em] px-[0.45em] text-[0.875em] font-semibold whitespace-nowrap", ON_FILL[p.tone])}
              style={{ flex: `${p.value} 1 0`, marginLeft: i ? 2 : 0, background: FILL[p.tone] }}
            >
              {fits ? text : ""}
            </div>
          );
        })
      )}
    </div>
  );
}

/** 细分段条：卡片里和数字放在一起，不印字 */
function ThinShareBar({ counts, className }: { counts: Counts; className?: string }) {
  const total = totalOf(counts);
  const label = total ? SHARE_TONES.map((t) => `${TONE_TEXT[t]} ${counts[t]}（${pct(counts[t], total)}）`).join("，") : "今天还没有舆情";
  return (
    <div role="img" aria-label={`今日情感：${label}`} title={label} className={cx("flex h-[0.5em] w-full gap-[2px]", className)}>
      {total === 0 ? (
        <div className="h-full w-full rounded-full bg-sunken" />
      ) : (
        SHARE_TONES.filter((t) => counts[t] > 0).map((t) => <div key={t} className="h-full min-w-[3px] rounded-full" style={{ flex: `${counts[t]} 1 0`, background: FILL[t] }} />)
      )}
    </div>
  );
}

/** 口碑波形按容器的实际高度绘制 */
function SizedWaveform({ daily, label, className }: { daily: DailyBucket[]; label: string; className?: string }) {
  const em = useContext(EmContext);
  const [ref, { height }] = useSize<HTMLDivElement>();
  return (
    <div ref={ref} className={cx("min-h-0", className)}>
      {height > 0 && <Waveform daily={daily} compact height={height} maxBar={Math.round(em)} label={label} />}
    </div>
  );
}

function DayAxis({ daily }: { daily: DailyBucket[] }) {
  if (!daily.length) return null;
  return (
    <div className="tnum mt-[0.15em] flex justify-between text-[0.6875em] text-ink-3" aria-hidden>
      <span>{fmtDay(daily[0]!.day)}</span>
      <span>今天</span>
    </div>
  );
}

/* ------------------------------------------------------------------ *
 * 各项目卡片：一屏放不下时自动翻页
 * ------------------------------------------------------------------ */

const CARD_MIN_W = 15; // em
const CARD_MIN_H = 10; // em
const CARD_GAP = 0.75; // em

/** 按可用空间排卡片：放得下就全放（行列数让卡片接近 16:9），放不下就按最多能放几张分页 */
function gridLayout(count: number, width: number, height: number, em: number): { cols: number; rows: number; perPage: number; pages: number } {
  const gap = CARD_GAP * em;
  const maxCols = Math.max(1, Math.floor((width + gap) / (CARD_MIN_W * em + gap)));
  const maxRows = Math.max(1, Math.floor((height + gap) / (CARD_MIN_H * em + gap)));
  if (count > maxCols * maxRows) return { cols: maxCols, rows: maxRows, perPage: maxCols * maxRows, pages: Math.ceil(count / (maxCols * maxRows)) };
  let best = { cols: Math.min(count, maxCols), rows: Math.ceil(count / Math.min(count, maxCols)) };
  let bestScore = Infinity;
  for (let cols = 1; cols <= Math.min(count, maxCols); cols += 1) {
    const rows = Math.ceil(count / cols);
    if (rows > maxRows) continue;
    const ratio = (width - gap * (cols - 1)) / cols / ((height - gap * (rows - 1)) / rows);
    const score = Math.abs(Math.log(ratio / 1.75)) + (cols * rows - count) * 0.08;
    if (score < bestScore) {
      bestScore = score;
      best = { cols, rows };
    }
  }
  return { ...best, perPage: count, pages: 1 };
}

const statusOf = (p: DisplayProject): ProjectStatus => statusFromWeek(true, p.week);

function ProjectGrid({ projects, days, reduced }: { projects: DisplayProject[]; days: number; reduced: boolean }) {
  const em = useContext(EmContext);
  const [ref, size] = useSize<HTMLDivElement>();
  const [page, setPage] = useState(0);
  const [hover, setHover] = useState(false);
  // 预警、关注的排在前面（翻页时总在第一页），同一状态内保持项目列表的顺序，刷新后位置不乱跳
  const sorted = useMemo(() => [...projects].sort((a, b) => STATUS_META[statusOf(a)].order - STATUS_META[statusOf(b)].order), [projects]);
  const layout = gridLayout(sorted.length, size.width, size.height, em);
  const pages = layout.pages;

  useEffect(() => {
    if (page >= pages) setPage(0);
  }, [page, pages]);
  useEffect(() => {
    if (pages <= 1 || hover) return;
    const t = setInterval(() => setPage((p) => (p + 1) % pages), PAGE_SECONDS * 1000);
    return () => clearInterval(t);
  }, [pages, hover]);

  const current = Math.min(page, pages - 1);
  const visible = sorted.slice(current * layout.perPage, (current + 1) * layout.perPage);
  return (
    <section aria-labelledby="grid-title" className="flex min-h-0 min-w-0 flex-1 flex-col portrait:min-h-[50%]">
      <div className="mb-[0.6em] flex items-center justify-between gap-[1em]">
        <h2 id="grid-title" className="text-[1.0625em] font-semibold">
          各项目今日声量与近 {days} 天口碑
        </h2>
        <div className="flex items-center gap-[1.2em]">
          {pages > 1 && <PageDots page={current} pages={pages} onPick={setPage} />}
          <ul className="flex list-none flex-wrap gap-x-[1em] p-0 text-[0.8125em] text-ink-2" aria-label="图例">
            {SHARE_TONES.map((t) => (
              <li key={t} className="inline-flex items-center gap-[0.35em]">
                <Swatch tone={t} />
                {TONE_TEXT[t]}
              </li>
            ))}
          </ul>
        </div>
      </div>
      <div ref={ref} className="min-h-0 flex-1" onPointerEnter={() => setHover(true)} onPointerLeave={() => setHover(false)}>
        {size.height > 0 && (
          <div
            key={current}
            className={cx("grid h-full gap-[0.75em]", !reduced && pages > 1 && "anim-fade")}
            style={{ gridTemplateColumns: `repeat(${layout.cols}, minmax(0, 1fr))`, gridTemplateRows: `repeat(${layout.rows}, minmax(0, 1fr))` }}
          >
            {visible.map((p) => (
              <ProjectCard key={p.id} p={p} />
            ))}
          </div>
        )}
      </div>
    </section>
  );
}

function PageDots({ page, pages, onPick }: { page: number; pages: number; onPick: (p: number) => void }) {
  return (
    <div className="flex items-center gap-[0.5em] text-[0.8125em] text-ink-2">
      <span className="tnum">
        第 {page + 1}/{pages} 页
      </span>
      <div className="flex gap-[0.35em]">
        {Array.from({ length: pages }, (_, i) => (
          <button
            key={i}
            type="button"
            aria-label={`第 ${i + 1} 页`}
            aria-current={i === page ? "page" : undefined}
            onClick={() => onPick(i)}
            className={cx("size-[0.6em] rounded-full", i === page ? "bg-ink" : "bg-line-strong hover:bg-ink-3")}
          />
        ))}
      </div>
    </div>
  );
}

function ProjectCard({ p }: { p: DisplayProject }) {
  const status = statusOf(p);
  const meta = STATUS_META[status];
  const Icon = meta.icon;
  const today = p.daily[p.daily.length - 1] ?? EMPTY_DAY;
  const yesterday = p.daily[p.daily.length - 2] ?? EMPTY_DAY;
  const hasData = p.daily.some((d) => totalOf(d) > 0);
  return (
    <article
      aria-label={`${p.name}：${meta.text}，今日 ${totalOf(today)} 条，差评 ${today.negative} 条${p.todayHighRisk ? `，高风险 ${p.todayHighRisk} 条` : ""}`}
      className={cx(
        "flex min-h-0 min-w-0 flex-col rounded-[0.75em] border bg-panel px-[1em] pt-[0.65em] pb-[0.5em]",
        // 红框只给今天出现高风险的项目（近 7 天的状态看右上角），全是红框就看不出重点了
        p.todayHighRisk > 0 ? "border-high/80" : "border-line",
      )}
    >
      <header className="flex items-center justify-between gap-[0.6em]">
        <h3 className="min-w-0 truncate text-[1.25em] leading-tight font-semibold" title={p.name}>
          {p.name}
        </h3>
        <span className="inline-flex shrink-0 items-center gap-[0.3em] text-[0.875em]" title={meta.hint}>
          {p.running && <span className="mr-[0.4em] text-ink-3">采集中</span>}
          <Icon className={cx("size-[1.15em]", meta.color)} aria-hidden />
          {meta.text}
        </span>
      </header>
      <div className="mt-[0.35em] flex items-end justify-between gap-[0.75em]">
        <p className="min-w-0 leading-none whitespace-nowrap">
          <span className="mr-[0.35em] text-[0.875em] text-ink-2">今日</span>
          <span className="num text-[2em] font-semibold">{fmtNum(totalOf(today))}</span>
          <span className="ml-[0.25em] text-ink-2">条</span>
        </p>
        <dl className="grid shrink-0 grid-flow-col gap-x-[0.9em] text-right">
          <MiniStat label="差评" value={today.negative} mark={today.negative > 0 ? <Swatch tone="negative" size="0.6em" /> : null} />
          <MiniStat label="高风险" value={p.todayHighRisk} mark={p.todayHighRisk > 0 ? <TriangleAlert className="size-[0.8em] text-high" aria-hidden /> : null} />
          <MiniStat label="昨日" value={totalOf(yesterday)} />
        </dl>
      </div>
      <ThinShareBar counts={today} className="mt-[0.5em]" />
      {hasData ? (
        <SizedWaveform daily={p.daily} label={`${p.name}近 ${p.daily.length} 天口碑`} className="mt-[0.5em] min-h-[2em] flex-1" />
      ) : (
        <p className="mt-[0.5em] grid min-h-[2em] flex-1 place-items-center text-[0.875em] text-ink-3">近 {p.daily.length} 天没有舆情</p>
      )}
      <DayAxis daily={p.daily} />
    </article>
  );
}

function MiniStat({ label, value, mark }: { label: string; value: number; mark?: ReactNode }) {
  return (
    <div>
      <dt className="text-[0.75em] text-ink-3">{label}</dt>
      <dd className="flex items-center justify-end gap-[0.25em] text-[1.125em] leading-tight font-semibold">
        {mark}
        <span className={cx("num", value ? "text-ink" : "text-ink-3")}>{fmtNum(value)}</span>
      </dd>
    </div>
  );
}

/* ------------------------------------------------------------------ *
 * 最新负面动态：超出高度时向上循环滚动
 * ------------------------------------------------------------------ */

function NegativeFeed({ items, reduced }: { items: MentionView[]; reduced: boolean }) {
  const em = useContext(EmContext);
  const now = useNow(30_000);
  const [boxRef, box] = useSize<HTMLDivElement>();
  const [listRef, list] = useSize<HTMLUListElement>();
  const scroll = !reduced && box.height > 0 && list.height > box.height + 4;
  // 每秒约 1.6 个字高，一条大约 3 秒；列表变了从头滚
  const style = scroll ? ({ "--feed-shift": `-${list.height}px`, "--feed-duration": `${Math.max(20, list.height / (em * 1.6))}s` } as CSSProperties) : undefined;
  const signature = items.map((m) => m.id).join(",");
  return (
    <aside aria-labelledby="feed-title" className="flex min-h-0 w-[26em] shrink-0 flex-col rounded-[0.75em] border border-line bg-panel portrait:h-[36%] portrait:w-auto">
      <header className="flex items-baseline justify-between gap-[0.75em] border-b border-line px-[1em] pt-[0.8em] pb-[0.6em]">
        <h2 id="feed-title" className="flex items-center gap-[0.45em] text-[1.0625em] font-semibold">
          <Swatch tone="negative" />
          最新负面动态
        </h2>
        <span className="text-[0.8125em] text-ink-3">近 7 天 · {items.length} 条</span>
      </header>
      <div
        ref={boxRef}
        className="group relative min-h-0 flex-1 overflow-hidden"
        style={scroll ? { maskImage: "linear-gradient(transparent, #000 1.25em, #000 calc(100% - 1.25em), transparent)" } : undefined}
      >
        {items.length === 0 ? (
          <div className="grid h-full place-items-center px-[1.5em] text-center">
            <div>
              <CircleCheck className="mx-auto size-[2.5em] text-ok" aria-hidden />
              <p className="mt-[0.5em] text-[1.0625em]">近 7 天没有差评</p>
            </div>
          </div>
        ) : (
          <div key={signature} className={cx(scroll && "anim-feed group-focus-within:[animation-play-state:paused] group-hover:[animation-play-state:paused]")} style={style}>
            <ul ref={listRef} className="list-none p-0">
              {items.map((m) => (
                <FeedItem key={m.id} m={m} now={now} />
              ))}
            </ul>
            {/* 第二遍接在后面，滚完一遍正好回到开头；只做视觉上的衔接，读屏和键盘跳过它 */}
            {scroll && (
              <ul aria-hidden inert className="list-none p-0">
                {items.map((m) => (
                  <FeedItem key={m.id} m={m} now={now} />
                ))}
              </ul>
            )}
          </div>
        )}
      </div>
    </aside>
  );
}

function FeedItem({ m, now }: { m: MentionView; now: number }) {
  const risk = m.ai.risk && m.ai.risk !== "none" && m.ai.risk !== "low" ? RISK_META[m.ai.risk] : null;
  const RiskIcon = risk?.icon;
  const fresh = now - Date.parse(m.matchedAt) < 3_600_000;
  const meta = [m.item.siteName || m.item.sourceName, m.ai.category].filter(Boolean).join(" · ");
  return (
    <li className="border-b border-line px-[1em] py-[0.75em]">
      <div className="flex items-center gap-[0.5em] text-[0.8125em] text-ink-2">
        <span
          className={cx("num grid size-[1.7em] shrink-0 place-items-center rounded-[0.3em] font-semibold", ON_FILL.negative)}
          style={{ background: FILL.negative }}
          aria-label={`差评${m.effective.score ? ` ${m.effective.score} 分` : ""}`}
        >
          {m.effective.score ?? "–"}
        </span>
        <span className="min-w-0 truncate font-medium text-ink">{m.projectName}</span>
        <span className="shrink-0">{fmtAgo(m.item.publishedAt ?? m.matchedAt, now)}</span>
        {risk && RiskIcon && (
          <span className="inline-flex shrink-0 items-center gap-[0.2em] text-ink">
            <RiskIcon className={cx("size-[1.1em]", risk.color)} aria-hidden />
            {risk.text}
          </span>
        )}
        {fresh && <span className="ml-auto shrink-0 rounded-[0.3em] border border-neg/60 px-[0.4em] leading-snug text-ink">新</span>}
      </div>
      <a href={m.item.url} target="_blank" rel="noreferrer noopener" className="mt-[0.35em] line-clamp-2 text-[1.0625em] leading-snug font-medium text-ink no-underline hover:underline">
        {m.item.title}
      </a>
      {m.ai.summary && <p className="mt-[0.25em] line-clamp-1 text-[0.875em] text-ink-2">{m.ai.summary}</p>}
      {meta && <p className="mt-[0.2em] truncate text-[0.8125em] text-ink-3">{meta}</p>}
    </li>
  );
}

/* ------------------------------------------------------------------ *
 * 工具条（鼠标移动时出现）与设置
 * ------------------------------------------------------------------ */

const toolBtn = "grid size-9 place-items-center rounded-full text-ink-2 transition-colors hover:bg-sunken hover:text-ink";

function Toolbar({
  visible,
  refresh,
  onRefreshChange,
  loading,
  onReload,
  onSettings,
  fullscreen,
  onToggleFullscreen,
}: {
  visible: boolean;
  refresh: number;
  onRefreshChange: (m: number) => void;
  loading: boolean;
  onReload: () => void;
  onSettings: () => void;
  fullscreen: boolean;
  onToggleFullscreen: () => void;
}) {
  return (
    <div
      role="toolbar"
      aria-label="展示模式工具条"
      className={cx(
        "fixed bottom-5 left-1/2 z-50 flex -translate-x-1/2 items-center gap-1 rounded-full border border-line-strong bg-panel/95 py-1.5 pr-1.5 pl-4 text-[13px] shadow-xl transition-opacity duration-300 focus-within:pointer-events-auto focus-within:opacity-100",
        visible ? "opacity-100" : "pointer-events-none opacity-0",
      )}
    >
      <label className="mr-1 flex items-center gap-2 text-ink-2">
        自动刷新
        <select
          value={refresh}
          onChange={(e) => onRefreshChange(Number(e.target.value))}
          className="rounded-md border border-line-strong bg-panel px-2 py-1 text-[13px] text-ink focus:border-btn focus:outline-none"
        >
          {DISPLAY_REFRESH_MINUTES.map((m) => (
            <option key={m} value={m}>
              每 {m} 分钟
            </option>
          ))}
        </select>
      </label>
      <button type="button" className={toolBtn} title="立即刷新（R）" aria-label="立即刷新" onClick={onReload}>
        <RefreshCw className={cx("size-4", loading && "motion-safe:animate-spin")} aria-hidden />
      </button>
      <button type="button" className={toolBtn} title="展示设置" aria-label="展示设置" onClick={onSettings}>
        <SlidersHorizontal className="size-4" aria-hidden />
      </button>
      <button type="button" className={toolBtn} title={fullscreen ? "退出全屏（F）" : "全屏（F）"} aria-label={fullscreen ? "退出全屏" : "全屏"} onClick={onToggleFullscreen}>
        {fullscreen ? <Minimize className="size-4" aria-hidden /> : <Maximize className="size-4" aria-hidden />}
      </button>
      <button type="button" onClick={exitDisplayMode} className="ml-1 inline-flex items-center gap-1.5 rounded-full bg-sunken px-3.5 py-1.5 font-medium text-ink transition-colors hover:bg-line-strong">
        <X className="size-4" aria-hidden />
        退出展示
        <kbd className="font-sans text-[11px] text-ink-3">Esc</kbd>
      </button>
    </div>
  );
}

function SettingsDialog({ open, onClose, settings, onChange }: { open: boolean; onClose: () => void; settings: Settings; onChange: (patch: Partial<Settings>) => void }) {
  const toast = useToast();
  const projects = useApi<ProjectView[]>(open ? "/api/projects" : null);
  const enabled = (projects.data ?? []).filter((p) => p.enabled);
  const selected = new Set(settings.projects ?? enabled.map((p) => p.id));
  const link = displayLink(settings);
  const toggle = (id: number) => {
    const next = new Set(enabled.filter((p) => selected.has(p.id)).map((p) => p.id));
    if (next.has(id)) next.delete(id);
    else next.add(id);
    if (!next.size) {
      toast("至少展示一个项目", "error");
      return;
    }
    // 全选时不记具体项目，以后新建的项目也会自动出现
    onChange({ projects: next.size === enabled.length ? null : [...next] });
  };
  return (
    <Dialog open={open} onClose={onClose} title="展示设置" width={560} footer={<Button variant="primary" onClick={onClose}>完成</Button>}>
      <div className="space-y-5">
        <Field label="大屏标题">
          <input className="field" value={settings.title} maxLength={TITLE_MAX} placeholder={DEFAULT_TITLE} onChange={(e) => onChange({ title: e.target.value })} />
        </Field>
        <div className="flex flex-wrap gap-x-8 gap-y-4">
          <Field label="口碑波形" group>
            <Segmented label="口碑波形天数" value={settings.days} onChange={(days) => onChange({ days })} options={DISPLAY_DAYS.map((d) => ({ value: d as number, label: `近 ${d} 天` }))} />
          </Field>
          <Field label="自动刷新" group>
            <Segmented label="自动刷新间隔" value={settings.refresh} onChange={(refresh) => onChange({ refresh })} options={DISPLAY_REFRESH_MINUTES.map((m) => ({ value: m as number, label: `${m} 分钟` }))} />
          </Field>
        </div>
        <Field label="配色" group hint="投影仪在明亮的会议室里用浅色更清楚；退出展示后恢复后台原来的配色。">
          <Segmented label="配色" value={settings.theme} onChange={(theme) => onChange({ theme })} options={(["dark", "light", "auto"] as Theme[]).map((t) => ({ value: t, label: THEME_TEXT[t] }))} />
        </Field>
        <Field label="展示的项目" group hint={settings.projects ? `已选 ${selected.size} 个；全选时以后新建的项目也会自动出现。` : "全部启用中的项目，以后新建的也会自动出现。"}>
          {projects.loading && !projects.data ? (
            <p className="text-[13px] text-ink-3">加载中…</p>
          ) : (
            <div className="grid max-h-56 grid-cols-2 gap-x-4 gap-y-1.5 overflow-y-auto pr-1">
              {enabled.map((p) => (
                <label key={p.id} className="flex items-center gap-2 text-[14px]">
                  <input type="checkbox" className="size-4 accent-[var(--c-btn)]" checked={selected.has(p.id)} onChange={() => toggle(p.id)} />
                  <span className="truncate">{p.name}</span>
                </label>
              ))}
            </div>
          )}
        </Field>
        <Field label="展示链接" group hint="在会议室电脑或副屏的浏览器里打开这个地址，按 F 全屏即可常驻。登录状态有访问就自动续期，7 天不访问才需要重新登录。">
          <div className="flex gap-2">
            <input className="field font-mono text-[12px]" readOnly value={link} onFocus={(e) => e.currentTarget.select()} aria-label="展示链接" />
            <Button onClick={() => void copyText(link).then((ok) => toast(ok ? "已复制展示链接" : "复制失败，请手动选中复制", ok ? "ok" : "error"))}>复制</Button>
          </div>
        </Field>
      </div>
    </Dialog>
  );
}
