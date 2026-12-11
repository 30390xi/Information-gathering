import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode, type Ref } from "react";
import { CircleAlert, CircleCheck, CirclePause, Info, LoaderCircle, TriangleAlert, X } from "lucide-react";
import type { MentionView, ProjectView, Risk } from "../../shared/types.ts";
import { SENTIMENT_TEXT } from "../../shared/types.ts";

export function cx(...parts: (string | false | null | undefined)[]): string {
  return parts.filter(Boolean).join(" ");
}

/* ------------------------------------------------------------------ *
 * 按钮与表单
 * ------------------------------------------------------------------ */

type ButtonProps = React.ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: "primary" | "secondary" | "ghost" | "danger";
  size?: "sm" | "md";
  busy?: boolean;
  icon?: ReactNode;
};

export function Button({ variant = "secondary", size = "md", busy, icon, className, children, disabled, ...rest }: ButtonProps) {
  return (
    <button
      type="button"
      {...rest}
      disabled={disabled || busy}
      className={cx(
        "inline-flex items-center justify-center gap-1.5 rounded-md font-medium whitespace-nowrap transition-colors disabled:cursor-not-allowed disabled:opacity-50",
        size === "sm" ? "h-7 px-2.5 text-[13px]" : "h-9 px-3.5 text-sm",
        variant === "primary" && "bg-btn text-btn-ink hover:bg-btn-2",
        variant === "secondary" && "border border-line-strong bg-panel text-ink hover:border-ink-3",
        variant === "ghost" && "text-ink-2 hover:bg-sunken hover:text-ink",
        variant === "danger" && "border border-line-strong bg-panel text-high hover:border-high",
        className,
      )}
    >
      {busy ? <LoaderCircle className="size-4 animate-spin" aria-hidden /> : icon}
      {children}
    </button>
  );
}

/**
 * 表单项。普通输入框用 <label> 包裹；里面有多个按钮的组合控件（词表输入）要传 group，
 * 否则点标题文字会触发组合控件里的第一个按钮（比如删掉第一个词）。
 */
export function Field({ label, hint, error, children, className, group }: { label: string; hint?: ReactNode; error?: string | null; children: ReactNode; className?: string; group?: boolean }) {
  const inner = (
    <>
      <span className="mb-1.5 block text-[13px] font-medium text-ink">{label}</span>
      {children}
      {hint && !error && <span className="mt-1.5 block text-[13px] leading-relaxed text-ink-3">{hint}</span>}
      {error && <span className="mt-1.5 block text-[13px] text-high">{error}</span>}
    </>
  );
  return group ? (
    <div role="group" aria-label={label} className={cx("block", className)}>
      {inner}
    </div>
  ) : (
    <label className={cx("block", className)}>{inner}</label>
  );
}

export function Toggle({ checked, onChange, label, disabled }: { checked: boolean; onChange: (v: boolean) => void; label: string; disabled?: boolean }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={cx(
        "relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors disabled:opacity-50",
        checked ? "bg-btn" : "bg-line-strong",
      )}
    >
      <span className={cx("inline-block size-4 rounded-full bg-panel shadow-sm transition-transform", checked ? "translate-x-[18px]" : "translate-x-0.5")} />
    </button>
  );
}

export function Segmented<T extends string | number>({
  value,
  options,
  onChange,
  label,
  size = "md",
}: {
  value: T;
  options: { value: T; label: string }[];
  onChange: (v: T) => void;
  label: string;
  size?: "sm" | "md";
}) {
  return (
    <div role="radiogroup" aria-label={label} className="inline-flex rounded-md border border-line-strong bg-panel p-0.5">
      {options.map((o) => (
        <button
          key={String(o.value)}
          type="button"
          role="radio"
          aria-checked={o.value === value}
          onClick={() => onChange(o.value)}
          className={cx(
            "rounded-[5px] font-medium transition-colors",
            size === "sm" ? "px-2 py-0.5 text-[13px]" : "px-3 py-1 text-sm",
            o.value === value ? "bg-sign text-white" : "text-ink-2 hover:text-ink",
          )}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

/** 词表输入：回车或逗号添加，粘贴多行自动拆分，点 × 删除 */
export function TagInput({ value, onChange, placeholder, label, max = 50 }: { value: string[]; onChange: (v: string[]) => void; placeholder?: string; label: string; max?: number }) {
  const [draft, setDraft] = useState("");
  const add = (raw: string) => {
    const words = raw
      .split(/[\n,，、；;]/)
      .map((w) => w.trim())
      .filter(Boolean);
    if (!words.length) return;
    const next = [...value];
    for (const w of words) if (!next.includes(w) && next.length < max) next.push(w);
    onChange(next);
    setDraft("");
  };
  return (
    <div className="field flex min-h-[38px] flex-wrap items-center gap-1.5 !py-1.5">
      {value.map((w) => (
        <span key={w} className="inline-flex items-center gap-1 rounded bg-sign-wash py-0.5 pr-1 pl-2 text-[13px] text-ink">
          {w}
          <button type="button" aria-label={`删除 ${w}`} onClick={() => onChange(value.filter((x) => x !== w))} className="rounded p-0.5 text-ink-3 hover:text-ink">
            <X className="size-3" aria-hidden />
          </button>
        </span>
      ))}
      <input
        aria-label={label}
        value={draft}
        placeholder={value.length ? "" : placeholder}
        onChange={(e) => {
          const v = e.target.value;
          if (/[,，、；;\n]/.test(v) && !(e.nativeEvent as InputEvent).isComposing) add(v);
          else setDraft(v);
        }}
        onKeyDown={(e) => {
          // 中文输入法选词时按的回车不算添加（isComposing / keyCode 229）
          if (e.nativeEvent.isComposing || e.keyCode === 229) return;
          if (e.key === "Enter") {
            e.preventDefault();
            add(draft);
          } else if (e.key === "Backspace" && !draft && value.length) {
            onChange(value.slice(0, -1));
          }
        }}
        onBlur={() => add(draft)}
        onPaste={(e) => {
          const text = e.clipboardData.getData("text");
          if (/[\n,，、]/.test(text)) {
            e.preventDefault();
            add(text);
          }
        }}
        className="min-w-[8em] flex-1 bg-transparent py-0.5 outline-none placeholder:text-ink-3"
      />
    </div>
  );
}

/* ------------------------------------------------------------------ *
 * 面板、空状态、加载
 * ------------------------------------------------------------------ */

/** 原文链接：手动补录时只贴了标题和正文的内容没有链接，只显示文字 */
export function OriginLink({ url, className, children, onClick, title }: { url: string; className?: string; children: ReactNode; onClick?: () => void; title?: string }) {
  if (!url) return <span className={className} title={title}>{children}</span>;
  return (
    <a href={url} target="_blank" rel="noreferrer noopener" className={className} onClick={onClick} title={title}>
      {children}
    </a>
  );
}

export function Panel({ title, actions, children, className, bodyClass }: { title?: ReactNode; actions?: ReactNode; children: ReactNode; className?: string; bodyClass?: string }) {
  return (
    <section className={cx("rounded-lg border border-line bg-panel", className)}>
      {(title || actions) && (
        <header className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-2.5">
          {typeof title === "string" ? <h2 className="text-[15px] font-semibold">{title}</h2> : title}
          {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
        </header>
      )}
      <div className={cx("p-4", bodyClass)}>{children}</div>
    </section>
  );
}

export function Empty({ title, children, action }: { title: string; children?: ReactNode; action?: ReactNode }) {
  return (
    <div className="flex flex-col items-start gap-2 px-1 py-8">
      <p className="font-semibold text-ink">{title}</p>
      {children && <div className="max-w-[40em] text-ink-2">{children}</div>}
      {action && <div className="mt-1">{action}</div>}
    </div>
  );
}

export function Spinner({ label = "加载中" }: { label?: string }) {
  return (
    <span className="inline-flex items-center gap-2 text-ink-3" role="status">
      <LoaderCircle className="size-4 animate-spin" aria-hidden />
      {label}
    </span>
  );
}

export function ErrorNote({ message, onRetry }: { message: string; onRetry?: () => void }) {
  return (
    <div className="flex items-center gap-3 rounded-md border border-high/40 bg-high/5 px-3 py-2 text-[13px] text-ink">
      <TriangleAlert className="size-4 shrink-0 text-high" aria-hidden />
      <span className="flex-1">{message}</span>
      {onRetry && (
        <Button size="sm" variant="ghost" onClick={onRetry}>
          重试
        </Button>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ *
 * 对话框与抽屉（原生 dialog：自带焦点限制与 Esc 关闭）
 * ------------------------------------------------------------------ */

function useDialog(open: boolean, onClose: () => void) {
  const ref = useRef<HTMLDialogElement | null>(null);
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) d.showModal();
    if (!open && d.open) d.close();
  }, [open]);
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    const onCancel = (e: Event) => {
      e.preventDefault();
      onClose();
    };
    d.addEventListener("cancel", onCancel);
    return () => d.removeEventListener("cancel", onCancel);
  }, [onClose]);
  return ref;
}

export function Dialog({ open, onClose, title, children, footer, width = 520 }: { open: boolean; onClose: () => void; title: string; children: ReactNode; footer?: ReactNode; width?: number }) {
  const ref = useDialog(open, onClose);
  return (
    <dialog
      ref={ref}
      onClick={(e) => e.target === ref.current && onClose()}
      style={{ maxWidth: `min(${width}px, calc(100vw - 32px))` }}
      className="anim-fade m-auto w-full rounded-lg border border-line bg-panel p-0 text-ink backdrop:bg-black/40"
    >
      {open && (
        <div className="flex max-h-[85vh] flex-col">
          <header className="flex items-center justify-between border-b border-line px-5 py-3">
            <h2 className="text-base font-semibold">{title}</h2>
            <button type="button" onClick={onClose} aria-label="关闭" className="rounded p-1 text-ink-3 hover:bg-sunken hover:text-ink">
              <X className="size-4" aria-hidden />
            </button>
          </header>
          <div className="overflow-y-auto px-5 py-4">{children}</div>
          {footer && <footer className="flex justify-end gap-2 border-t border-line px-5 py-3">{footer}</footer>}
        </div>
      )}
    </dialog>
  );
}

export function Drawer({
  open,
  onClose,
  title,
  children,
  footer,
  bodyRef,
}: {
  open: boolean;
  onClose: () => void;
  title: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
  /** 内容滚动区（切换条目时滚回顶部、定位到某一处） */
  bodyRef?: Ref<HTMLDivElement>;
}) {
  const ref = useDialog(open, onClose);
  return (
    <dialog
      ref={ref}
      onClick={(e) => e.target === ref.current && onClose()}
      className="anim-drawer ml-auto h-dvh max-h-dvh w-[min(720px,100vw)] max-w-none border-l border-line bg-panel p-0 text-ink backdrop:bg-black/30"
    >
      {open && (
        <div className="flex h-full flex-col">
          <header className="flex items-start justify-between gap-3 border-b border-line px-5 py-3.5">
            <div className="min-w-0 flex-1">{title}</div>
            <button type="button" onClick={onClose} aria-label="关闭" className="rounded p-1 text-ink-3 hover:bg-sunken hover:text-ink">
              <X className="size-5" aria-hidden />
            </button>
          </header>
          <div ref={bodyRef} className="flex-1 overflow-y-auto px-5 py-4">
            {children}
          </div>
          {footer && <footer className="flex flex-wrap justify-end gap-2 border-t border-line px-5 py-3">{footer}</footer>}
        </div>
      )}
    </dialog>
  );
}

/* ------------------------------------------------------------------ *
 * 提示
 * ------------------------------------------------------------------ */

type Toast = { id: number; text: string; kind: "ok" | "error" };
const ToastCtx = createContext<(text: string, kind?: "ok" | "error") => void>(() => undefined);

export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<Toast[]>([]);
  const push = useCallback((text: string, kind: "ok" | "error" = "ok") => {
    const id = Date.now() + Math.random();
    setItems((xs) => [...xs.slice(-3), { id, text, kind }]);
    setTimeout(() => setItems((xs) => xs.filter((x) => x.id !== id)), kind === "error" ? 7000 : 3500);
  }, []);
  return (
    <ToastCtx.Provider value={push}>
      {children}
      <div aria-live="polite" className="pointer-events-none fixed top-4 left-1/2 z-50 flex max-w-[calc(100vw-2rem)] -translate-x-1/2 flex-col items-center gap-2 print:hidden">
        {items.map((t) => (
          <div key={t.id} className="anim-fade pointer-events-auto flex max-w-sm items-start gap-2 rounded-md border border-line bg-panel px-3.5 py-2.5 text-sm shadow-lg">
            {t.kind === "ok" ? <CircleCheck className="mt-0.5 size-4 shrink-0 text-ok" aria-hidden /> : <TriangleAlert className="mt-0.5 size-4 shrink-0 text-high" aria-hidden />}
            <span>{t.text}</span>
          </div>
        ))}
      </div>
    </ToastCtx.Provider>
  );
}

export function useToast() {
  return useContext(ToastCtx);
}

/* ------------------------------------------------------------------ *
 * 舆情专用：情感分、风险、项目状态
 * ------------------------------------------------------------------ */

export type Tone = "positive" | "neutral" | "negative" | "pending" | "irrelevant";

export function toneOf(m: MentionView): Tone {
  if (m.effective.relevant === false) return "irrelevant";
  return m.effective.label ?? "pending";
}

export const TONE_TEXT: Record<Tone, string> = { ...SENTIMENT_TEXT, pending: "待研判", irrelevant: "不相关" };

const TONE_FILL: Record<Tone, string> = {
  positive: "bg-pos text-white",
  neutral: "bg-neu text-ink",
  negative: "bg-neg text-white",
  pending: "bg-pend text-on-pend",
  irrelevant: "border border-line-strong text-ink-3",
};

/** 情感分：色块里是分数（没有分数时用短横），下面是文字，颜色从不单独表达含义 */
export function ScoreTile({ tone, score, size = "md" }: { tone: Tone; score: number | null; size?: "sm" | "md" }) {
  return (
    <span className="inline-flex flex-col items-center gap-1" aria-label={`${TONE_TEXT[tone]}${score ? `，${score} 分` : ""}`}>
      <span className={cx("num grid place-items-center rounded-md font-semibold", TONE_FILL[tone], size === "sm" ? "size-7 text-sm" : "size-9 text-lg")}>{score ?? "–"}</span>
      <span className="text-[12px] leading-none text-ink-2">{TONE_TEXT[tone]}</span>
    </span>
  );
}

export function ToneSwatch({ tone }: { tone: Tone }) {
  return <span aria-hidden className={cx("inline-block size-2.5 shrink-0 rounded-[3px]", tone === "irrelevant" ? "border border-line-strong" : TONE_FILL[tone].split(" ")[0])} />;
}

export const RISK_META: Record<Exclude<Risk, "none">, { text: string; icon: typeof TriangleAlert; color: string }> = {
  high: { text: "高风险", icon: TriangleAlert, color: "text-high" },
  medium: { text: "中风险", icon: CircleAlert, color: "text-mid" },
  low: { text: "低风险", icon: Info, color: "text-low" },
};

export function RiskTag({ risk }: { risk: Risk | null }) {
  if (!risk || risk === "none") return null;
  const m = RISK_META[risk];
  const Icon = m.icon;
  return (
    <span className="inline-flex items-center gap-1 text-[13px] text-ink">
      <Icon className={cx("size-3.5", m.color)} aria-hidden />
      {m.text}
    </span>
  );
}

export type ProjectStatus = "alert" | "watch" | "calm" | "off";

export function projectStatus(p: ProjectView): ProjectStatus {
  return statusFromWeek(p.enabled, p.stats.week);
}

/** 项目状态只看近 7 天：有高风险 = 预警，有差评 = 关注，否则平稳 */
export function statusFromWeek(enabled: boolean, week: { negative: number; highRisk: number }): ProjectStatus {
  if (!enabled) return "off";
  if (week.highRisk > 0) return "alert";
  if (week.negative > 0) return "watch";
  return "calm";
}

export const STATUS_META: Record<ProjectStatus, { text: string; hint: string; icon: typeof TriangleAlert; color: string; order: number }> = {
  alert: { text: "预警", hint: "近 7 天有高风险舆情", icon: TriangleAlert, color: "text-high", order: 0 },
  watch: { text: "关注", hint: "近 7 天有差评", icon: CircleAlert, color: "text-mid", order: 1 },
  calm: { text: "平稳", hint: "近 7 天没有差评", icon: CircleCheck, color: "text-ok", order: 2 },
  off: { text: "已停用", hint: "不再自动采集", icon: CirclePause, color: "text-ink-3", order: 3 },
};

export function StatusMark({ status, withText = true }: { status: ProjectStatus; withText?: boolean }) {
  const m = STATUS_META[status];
  const Icon = m.icon;
  return (
    <span className="inline-flex items-center gap-1 text-[13px] text-ink" title={m.hint}>
      <Icon className={cx("size-4 shrink-0", m.color)} aria-hidden />
      {withText ? m.text : <span className="sr-only">{m.text}</span>}
    </span>
  );
}

/** 分页：上一页 / 第 n 页，共 m 页 / 下一页 */
export function Pager({ page, pageSize, total, onPage }: { page: number; pageSize: number; total: number; onPage: (p: number) => void }) {
  const pages = Math.max(1, Math.ceil(total / pageSize));
  if (pages <= 1) return null;
  return (
    <nav aria-label="分页" className="flex items-center gap-2 text-[13px] text-ink-2">
      <Button size="sm" disabled={page <= 1} onClick={() => onPage(page - 1)}>
        上一页
      </Button>
      <span className="tnum">
        第 {page} 页，共 {pages} 页
      </span>
      <Button size="sm" disabled={page >= pages} onClick={() => onPage(page + 1)}>
        下一页
      </Button>
    </nav>
  );
}
