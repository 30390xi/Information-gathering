import { useId, useState, type ButtonHTMLAttributes, type ReactNode } from "react";
import { X } from "lucide-react";
import type { Range } from "../../../shared/radar-range.ts";
import { t } from "../lib/i18n.ts";

export const INPUT =
  "h-8 w-full rounded-md border border-ink-200 bg-surface px-2.5 text-[13px] text-ink-950 outline-none transition-colors placeholder:text-ink-400 focus:border-accent";
export const TEXTAREA =
  "w-full rounded-md border border-ink-200 bg-surface px-2.5 py-2 text-[13px] leading-relaxed text-ink-950 outline-none transition-colors placeholder:text-ink-400 focus:border-accent";
export const SELECT =
  "h-8 rounded-md border border-ink-200 bg-surface px-2 text-[13px] text-ink-950 outline-none focus:border-accent";

export function Button({ variant = "secondary", size = "md", className = "", ...props }: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: "primary" | "secondary" | "ghost" | "danger"; size?: "sm" | "md" }) {
  const base = "inline-flex shrink-0 items-center justify-center gap-1.5 rounded-md font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-50";
  const sizes = size === "sm" ? "h-7 px-2 text-[12px]" : "h-8 px-3 text-[12px]";
  const variants = {
    primary: "bg-solid text-on-solid hover:bg-solid-hover",
    secondary: "border border-ink-200 bg-surface text-ink-700 hover:bg-surface-hover hover:text-ink-950",
    ghost: "text-ink-500 hover:bg-surface-hover hover:text-ink-950",
    danger: "border border-alert-border bg-surface text-alert hover:bg-alert-subtle",
  } as const;
  return <button type="button" className={`${base} ${sizes} ${variants[variant]} ${className}`} {...props} />;
}

export function Field({ label, hint, children, className = "" }: { label: string; hint?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <label className={`flex min-w-0 flex-col gap-1 ${className}`}>
      <span className="text-[12px] font-medium text-ink-700">{label}</span>
      {children}
      {hint ? <span className="text-[11px] leading-relaxed text-ink-500">{hint}</span> : null}
    </label>
  );
}

export function Section({ title, description, actions, children }: { title: string; description?: ReactNode; actions?: ReactNode; children: ReactNode }) {
  return (
    <section className="border-b border-ink-100 px-5 py-4 last:border-b-0">
      <div className="mb-3 flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 className="text-[13px] font-semibold text-ink-950">{title}</h3>
          {description ? <p className="mt-0.5 text-[12px] leading-relaxed text-ink-500">{description}</p> : null}
        </div>
        {actions ? <div className="flex shrink-0 items-center gap-1.5">{actions}</div> : null}
      </div>
      {children}
    </section>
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
      className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors disabled:opacity-50 ${checked ? "bg-accent-solid" : "bg-ink-300"}`}
    >
      <span className={`inline-block size-4 rounded-full bg-knob shadow transition-transform ${checked ? "translate-x-[18px]" : "translate-x-0.5"}`} />
    </button>
  );
}

export function Segmented<T extends string>({ value, options, onChange, label }: { value: T; options: { value: T; label: string }[]; onChange: (v: T) => void; label: string }) {
  return (
    <div role="radiogroup" aria-label={label} className="inline-flex rounded-md bg-canvas p-0.5">
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          role="radio"
          aria-checked={value === o.value}
          onClick={() => onChange(o.value)}
          className={`rounded px-2.5 py-1 text-[12px] font-medium transition-colors ${value === o.value ? "bg-surface text-ink-950 shadow-sm" : "text-ink-500 hover:text-ink-950"}`}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

export function Badge({ tone = "neutral", children, title }: { tone?: "neutral" | "accent" | "good" | "warn" | "bad"; children: ReactNode; title?: string }) {
  const tones = {
    neutral: "bg-canvas-subtle text-ink-600",
    accent: "bg-brand-subtle text-accent",
    good: "bg-deal-subtle text-deal",
    warn: "bg-code-subtle text-code",
    bad: "bg-alert-subtle text-alert",
  } as const;
  return (
    <span title={title} className={`inline-flex items-center gap-1 rounded px-1.5 py-px text-[11px] font-medium whitespace-nowrap ${tones[tone]}`}>
      {children}
    </span>
  );
}

/** 关键词输入：回车或逗号确认成标签，退格删除最后一个。 */
export function TagInput({ values, onChange, placeholder, max = 50, tone = "accent", label }: { values: string[]; onChange: (v: string[]) => void; placeholder?: string; max?: number; tone?: "accent" | "bad"; label: string }) {
  const [draft, setDraft] = useState("");
  const id = useId();
  const commit = (raw: string) => {
    const parts = raw.split(/[,，\n]/).map((s) => s.trim()).filter(Boolean);
    if (!parts.length) return;
    const next = [...values];
    for (const p of parts) if (!next.some((v) => v.toLowerCase() === p.toLowerCase()) && next.length < max) next.push(p.slice(0, 64));
    onChange(next);
    setDraft("");
  };
  const chip = tone === "bad" ? "border-alert-border bg-alert-subtle text-alert" : "border-brand-border bg-brand-subtle text-accent";
  return (
    <div className="flex min-h-8 w-full flex-wrap items-center gap-1 rounded-md border border-ink-200 bg-surface px-1.5 py-1 focus-within:border-accent">
      {values.map((v) => (
        <span key={v} className={`inline-flex max-w-full items-center gap-0.5 rounded border px-1.5 py-px text-[12px] ${chip}`}>
          <span className="truncate">{v}</span>
          <button type="button" aria-label={t("移除 {name}", { name: v })} onClick={() => onChange(values.filter((x) => x !== v))} className="rounded p-px opacity-70 hover:opacity-100">
            <X size={11} />
          </button>
        </span>
      ))}
      <input
        id={id}
        aria-label={label}
        value={draft}
        onChange={(e) => {
          const v = e.target.value;
          if (/[,，]/.test(v)) commit(v);
          else setDraft(v);
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            commit(draft);
          } else if (e.key === "Backspace" && !draft && values.length) {
            onChange(values.slice(0, -1));
          }
        }}
        onBlur={() => commit(draft)}
        onPaste={(e) => {
          const text = e.clipboardData.getData("text");
          if (/[,，\n]/.test(text)) {
            e.preventDefault();
            commit(draft + text);
          }
        }}
        placeholder={values.length ? "" : placeholder}
        className="h-6 min-w-24 flex-1 bg-transparent px-1 text-[13px] text-ink-950 outline-none placeholder:text-ink-400"
      />
    </div>
  );
}

/** 按区间高亮一段文字（区间来自服务端，已映射到原文下标）。 */
export function Highlight({ text, ranges }: { text: string; ranges: Range[] }) {
  if (!ranges.length) return <>{text}</>;
  const out: ReactNode[] = [];
  let at = 0;
  ranges.forEach(([s, e], i) => {
    if (s > at) out.push(text.slice(at, s));
    out.push(
      <mark key={i} className="rounded-[3px] bg-code-subtle px-px text-inherit">
        {text.slice(s, e)}
      </mark>,
    );
    at = e;
  });
  if (at < text.length) out.push(text.slice(at));
  return <>{out}</>;
}

/** 最近 7 天命中的迷你柱状图。 */
export function Sparkline({ values, label }: { values: number[]; label: string }) {
  const max = Math.max(1, ...values);
  return (
    <svg role="img" aria-label={label} viewBox="0 0 70 18" className="h-[18px] w-[70px] shrink-0">
      {values.map((v, i) => {
        const h = v ? Math.max(2, (v / max) * 16) : 1;
        return <rect key={i} x={i * 10 + 1} y={18 - h} width="7" height={h} rx="1" className={v ? "fill-accent" : "fill-ink-200"} opacity={v ? 0.35 + 0.65 * (v / max) : 1} />;
      })}
    </svg>
  );
}

export function Empty({ icon, title, children }: { icon?: ReactNode; title: string; children?: ReactNode }) {
  return (
    <div className="flex flex-col items-center justify-center gap-2 px-6 py-14 text-center">
      {icon ? <div className="text-ink-300">{icon}</div> : null}
      <p className="text-[13px] font-medium text-ink-700">{title}</p>
      {children ? <div className="max-w-md text-[12px] leading-relaxed text-ink-500">{children}</div> : null}
    </div>
  );
}

export function Notice({ tone = "warn", children }: { tone?: "warn" | "bad" | "info" | "good"; children: ReactNode }) {
  const tones = {
    warn: "border-code-border bg-code-subtle text-code",
    bad: "border-alert-border bg-alert-subtle text-alert",
    info: "border-brand-border bg-brand-subtle text-accent",
    good: "border-deal-border bg-deal-subtle text-deal",
  } as const;
  return <div className={`rounded-md border px-3 py-2 text-[12px] leading-relaxed ${tones[tone]}`}>{children}</div>;
}
