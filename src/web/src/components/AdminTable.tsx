/**
 * 后台列表页的公共部件（RuoYi 式）：顶部搜索表单、操作工具栏、带勾选的表格、分页。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ChevronLeft, ChevronRight, RefreshCw, RotateCcw, Search } from "lucide-react";
import { Button, cx } from "../ui.tsx";

/** 支持「部分选中」状态的勾选框 */
export function Checkbox({ checked, indeterminate = false, onChange, label }: { checked: boolean; indeterminate?: boolean; onChange: (v: boolean) => void; label: string }) {
  const ref = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    if (ref.current) ref.current.indeterminate = indeterminate && !checked;
  }, [indeterminate, checked]);
  return <input ref={ref} type="checkbox" aria-label={label} checked={checked} onChange={(e) => onChange(e.target.checked)} className="size-4 cursor-pointer accent-[var(--c-btn)] align-middle" />;
}

/** 搜索表单：一行行内表单，回车即搜索 */
export function SearchForm({ children, onSearch, onReset }: { children: ReactNode; onSearch: () => void; onReset: () => void }) {
  return (
    <form
      role="search"
      onSubmit={(e) => {
        e.preventDefault();
        onSearch();
      }}
      className="mb-3 flex flex-wrap items-end gap-x-4 gap-y-3 rounded-lg border border-line bg-panel px-4 py-3"
    >
      {children}
      <div className="flex gap-2">
        <Button type="submit" variant="primary" size="sm" icon={<Search className="size-3.5" aria-hidden />}>
          搜索
        </Button>
        <Button size="sm" icon={<RotateCcw className="size-3.5" aria-hidden />} onClick={onReset}>
          重置
        </Button>
      </div>
    </form>
  );
}

export function FormItem({ label, children, width = "w-36" }: { label: string; children: ReactNode; width?: string }) {
  return (
    <label className="flex items-center gap-2 text-[13px]">
      <span className="shrink-0 text-ink-2">{label}</span>
      <span className={width}>{children}</span>
    </label>
  );
}

/** 工具栏：左侧操作按钮，右侧选中数与刷新 */
export function Toolbar({ children, selected, onRefresh, loading }: { children: ReactNode; selected: number; onRefresh: () => void; loading?: boolean }) {
  return (
    <div className="flex flex-wrap items-center gap-2 border-b border-line px-4 py-2.5">
      {children}
      <span className="ml-auto text-[13px] text-ink-3">{selected ? `已选 ${selected} 条` : ""}</span>
      <button type="button" onClick={onRefresh} aria-label="刷新" title="刷新" className="grid size-8 place-items-center rounded-md border border-line-strong text-ink-2 hover:border-ink-3 hover:text-ink">
        <RefreshCw className={cx("size-3.5", loading && "animate-spin")} aria-hidden />
      </button>
    </div>
  );
}

/** 当前页的勾选状态；翻页、筛选变化时由调用方 clear() */
export function useSelection(pageIds: number[]) {
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const allOnPage = pageIds.length > 0 && pageIds.every((id) => selected.has(id));
  const someOnPage = pageIds.some((id) => selected.has(id));
  const toggle = useCallback((id: number, on: boolean) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });
  }, []);
  const toggleAll = useCallback(
    (on: boolean) =>
      setSelected((prev) => {
        const next = new Set(prev);
        for (const id of pageIds) {
          if (on) next.add(id);
          else next.delete(id);
        }
        return next;
      }),
    [pageIds],
  );
  const clear = useCallback(() => setSelected(new Set()), []);
  const ids = useMemo(() => [...selected], [selected]);
  return { selected, ids, allOnPage, someOnPage, toggle, toggleAll, clear };
}

export function Pagination({
  page,
  pageSize,
  total,
  onPage,
  onPageSize,
  pageSizes = [10, 20, 50, 100],
}: {
  page: number;
  pageSize: number;
  total: number;
  onPage: (p: number) => void;
  onPageSize: (n: number) => void;
  pageSizes?: number[];
}) {
  const pages = Math.max(1, Math.ceil(total / pageSize));
  return (
    <div className="flex flex-wrap items-center justify-end gap-3 px-4 py-2.5 text-[13px] text-ink-2">
      <span className="tnum">共 {total} 条</span>
      <select aria-label="每页条数" className="field !w-auto !py-1 text-[13px]" value={pageSize} onChange={(e) => onPageSize(Number(e.target.value))}>
        {pageSizes.map((n) => (
          <option key={n} value={n}>
            {n} 条/页
          </option>
        ))}
      </select>
      <div className="flex items-center gap-1">
        <button type="button" aria-label="上一页" disabled={page <= 1} onClick={() => onPage(page - 1)} className="grid size-8 place-items-center rounded-md border border-line-strong disabled:opacity-40">
          <ChevronLeft className="size-4" aria-hidden />
        </button>
        <span className="tnum px-2">
          {page} / {pages}
        </span>
        <button type="button" aria-label="下一页" disabled={page >= pages} onClick={() => onPage(page + 1)} className="grid size-8 place-items-center rounded-md border border-line-strong disabled:opacity-40">
          <ChevronRight className="size-4" aria-hidden />
        </button>
      </div>
    </div>
  );
}

/** 表格单元格里的文字按钮（详情、删除…） */
export function LinkButton({ children, onClick, danger, disabled }: { children: ReactNode; onClick: () => void; danger?: boolean; disabled?: boolean }) {
  return (
    <button type="button" disabled={disabled} onClick={onClick} className={cx("rounded px-1 text-[13px] underline-offset-2 hover:underline disabled:opacity-40", danger ? "text-high" : "text-ink-2 hover:text-ink")}>
      {children}
    </button>
  );
}

export const TH = "px-3 py-2 text-left text-[13px] font-medium whitespace-nowrap text-ink-2";
export const TD = "px-3 py-2.5 align-top";
