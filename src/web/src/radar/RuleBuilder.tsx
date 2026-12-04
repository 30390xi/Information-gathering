import { useState } from "react";
import { Plus, Trash2, FolderPlus } from "lucide-react";
import {
  CONDITION_LABEL,
  RULE_LIMITS,
  TEXT_FIELD_LABEL,
  isSafeRegex,
  type ConditionType,
  type RuleCondition,
  type RuleGroup,
  type RuleNode,
  type TextField,
} from "../../../shared/radar-rule.ts";
import { t } from "../lib/i18n.ts";
import type { RadarMeta } from "./api.ts";
import { Button, INPUT, SELECT, Segmented, TagInput } from "./ui.tsx";

const TYPES: ConditionType[] = ["keywords", "regex", "source", "category", "kind", "tag", "domain", "lang", "age", "score"];
const FIELDS: TextField[] = ["text", "title", "summary", "content", "author", "url"];

export function defaultCondition(type: ConditionType): RuleCondition {
  switch (type) {
    case "keywords": return { type, field: "text", values: [], quantifier: "any" };
    case "regex": return { type, field: "title", pattern: "" };
    case "lang": return { type, value: "zh" };
    case "age": return { type, maxHours: 72 };
    case "score": return { type, min: 50 };
    default: return { type, values: [] };
  }
}

type Props = { value: RuleGroup; onChange: (next: RuleGroup) => void; meta: RadarMeta };

/** 可视化规则构建器：分组（全部满足 / 任一满足）可嵌套，每个节点都能取反。 */
export function RuleBuilder({ value, onChange, meta }: Props) {
  return <GroupBox node={value} depth={0} onChange={(n) => onChange(n as RuleGroup)} meta={meta} />;
}

function GroupBox({ node, depth, onChange, onRemove, meta }: { node: RuleGroup; depth: number; onChange: (n: RuleNode) => void; onRemove?: () => void; meta: RadarMeta }) {
  const setChild = (i: number, child: RuleNode) => onChange({ ...node, children: node.children.map((c, j) => (j === i ? child : c)) });
  const removeChild = (i: number) => onChange({ ...node, children: node.children.filter((_, j) => j !== i) });
  return (
    <div className={depth ? "rounded-md border border-ink-200 bg-canvas/60 p-2.5" : ""}>
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <Segmented
          label={t("分组关系")}
          value={node.op}
          onChange={(op) => onChange({ ...node, op })}
          options={[{ value: "and", label: t("全部满足") }, { value: "or", label: t("任一满足") }]}
        />
        <label className="inline-flex items-center gap-1.5 text-[12px] text-ink-600">
          <input type="checkbox" checked={Boolean(node.not)} onChange={(e) => onChange({ ...node, not: e.target.checked || undefined })} className="size-3.5 accent-[var(--color-accent)]" />
          {t("整组取反")}
        </label>
        <span className="ml-auto flex items-center gap-1">
          <Button size="sm" variant="ghost" onClick={() => onChange({ ...node, children: [...node.children, defaultCondition("keywords")] })}>
            <Plus size={13} /> {t("条件")}
          </Button>
          {depth < RULE_LIMITS.maxDepth - 2 ? (
            <Button size="sm" variant="ghost" onClick={() => onChange({ ...node, children: [...node.children, { type: "group", op: node.op === "and" ? "or" : "and", children: [defaultCondition("keywords")] }] })}>
              <FolderPlus size={13} /> {t("子分组")}
            </Button>
          ) : null}
          {onRemove ? (
            <Button size="sm" variant="ghost" aria-label={t("删除分组")} onClick={onRemove}>
              <Trash2 size={13} />
            </Button>
          ) : null}
        </span>
      </div>
      <div className="space-y-2 border-l-2 border-ink-200 pl-3">
        {node.children.length === 0 ? <p className="py-1 text-[12px] text-ink-400">{t("空分组：至少添加一个条件")}</p> : null}
        {node.children.map((child, i) =>
          child.type === "group" ? (
            <GroupBox key={i} node={child} depth={depth + 1} onChange={(n) => setChild(i, n)} onRemove={() => removeChild(i)} meta={meta} />
          ) : (
            <ConditionRow key={i} node={child} onChange={(n) => setChild(i, n)} onRemove={() => removeChild(i)} meta={meta} />
          ),
        )}
      </div>
    </div>
  );
}

function ChipSelect({ values, options, onChange, allowCustom, placeholder }: { values: string[]; options: { value: string; label: string }[]; onChange: (v: string[]) => void; allowCustom?: boolean; placeholder: string }) {
  const [custom, setCustom] = useState("");
  const labelOf = new Map(options.map((o) => [o.value, o.label]));
  return (
    <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1">
      {values.map((v) => (
        <span key={v} className="inline-flex items-center gap-1 rounded border border-brand-border bg-brand-subtle px-1.5 py-px text-[12px] text-accent">
          {labelOf.get(v) ?? v}
          <button type="button" aria-label={t("移除 {name}", { name: labelOf.get(v) ?? v })} onClick={() => onChange(values.filter((x) => x !== v))} className="opacity-70 hover:opacity-100">×</button>
        </span>
      ))}
      <select
        aria-label={placeholder}
        className={`${SELECT} h-7 max-w-56 text-[12px]`}
        value=""
        onChange={(e) => {
          if (e.target.value && !values.includes(e.target.value)) onChange([...values, e.target.value]);
        }}
      >
        <option value="">{placeholder}</option>
        {options.filter((o) => !values.includes(o.value)).map((o) => (
          <option key={o.value} value={o.value}>{o.label}</option>
        ))}
      </select>
      {allowCustom ? (
        <input
          value={custom}
          onChange={(e) => setCustom(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && custom.trim()) {
              e.preventDefault();
              if (!values.includes(custom.trim())) onChange([...values, custom.trim()]);
              setCustom("");
            }
          }}
          placeholder={t("或输入 id，支持 rss-*")}
          aria-label={t("输入来源 id")}
          className={`${INPUT} h-7 w-40 text-[12px]`}
        />
      ) : null}
    </div>
  );
}

function ConditionRow({ node, onChange, onRemove, meta }: { node: RuleCondition; onChange: (n: RuleNode) => void; onRemove: () => void; meta: RadarMeta }) {
  const regexBad = node.type === "regex" && node.pattern.length > 0 && !isSafeRegex(node.pattern);
  return (
    <div className="rounded-md border border-ink-200 bg-surface p-2">
      <div className="flex flex-wrap items-center gap-1.5">
        <select aria-label={t("条件类型")} className={`${SELECT} h-7 text-[12px]`} value={node.type} onChange={(e) => onChange(defaultCondition(e.target.value as ConditionType))}>
          {TYPES.map((type) => <option key={type} value={type}>{t(CONDITION_LABEL[type])}</option>)}
        </select>
        {(node.type === "keywords" || node.type === "regex") ? (
          <select aria-label={t("匹配字段")} className={`${SELECT} h-7 text-[12px]`} value={node.field} onChange={(e) => onChange({ ...node, field: e.target.value as TextField })}>
            {FIELDS.map((f) => <option key={f} value={f}>{t(TEXT_FIELD_LABEL[f])}</option>)}
          </select>
        ) : null}
        {node.type === "keywords" ? (
          <select aria-label={t("满足方式")} className={`${SELECT} h-7 text-[12px]`} value={node.quantifier} onChange={(e) => onChange({ ...node, quantifier: e.target.value as "any" | "all" })}>
            <option value="any">{t("含任一")}</option>
            <option value="all">{t("全部包含")}</option>
          </select>
        ) : null}
        <label className="inline-flex items-center gap-1 text-[12px] text-ink-600">
          <input type="checkbox" checked={Boolean(node.not)} onChange={(e) => onChange({ ...node, not: e.target.checked || undefined })} className="size-3.5 accent-[var(--color-alert)]" />
          {t("排除")}
        </label>
        <Button size="sm" variant="ghost" className="ml-auto" aria-label={t("删除条件")} onClick={onRemove}>
          <Trash2 size={13} />
        </Button>
      </div>
      <div className="mt-1.5">
        {node.type === "keywords" ? (
          <TagInput label={t("关键词")} values={node.values} onChange={(values) => onChange({ ...node, values })} tone={node.not ? "bad" : "accent"} placeholder={t("输入关键词后回车；结尾加 * 表示前缀匹配")} />
        ) : node.type === "regex" ? (
          <div>
            <input aria-label={t("正则表达式")} className={`${INPUT} font-mono ${regexBad ? "border-alert" : ""}`} value={node.pattern} onChange={(e) => onChange({ ...node, pattern: e.target.value })} placeholder={t("华为|小米|apple\\s?watch")} />
            <p className={`mt-1 text-[11px] ${regexBad ? "text-alert" : "text-ink-500"}`}>
              {regexBad ? t("正则无效或超出安全子集：≤80 字符，不支持反向引用、环视和嵌套量词") : t("作用于归一化文本：已转小写、繁转简、全角转半角")}
            </p>
          </div>
        ) : node.type === "source" ? (
          <ChipSelect values={node.values} onChange={(values) => onChange({ ...node, values })} allowCustom placeholder={t("＋ 添加信息源")} options={meta.sources.map((s) => ({ value: s.id, label: s.name }))} />
        ) : node.type === "category" ? (
          <ChipSelect values={node.values} onChange={(values) => onChange({ ...node, values })} placeholder={t("＋ 添加分类")} options={meta.categories.map((c) => ({ value: c.key, label: t(c.label) }))} />
        ) : node.type === "kind" ? (
          <ChipSelect values={node.values} onChange={(values) => onChange({ ...node, values })} placeholder={t("＋ 添加形态")} options={meta.kinds.map((k) => ({ value: k.key, label: t(k.label) }))} />
        ) : node.type === "tag" || node.type === "domain" ? (
          <TagInput label={t(CONDITION_LABEL[node.type])} values={node.values} onChange={(values) => onChange({ ...node, values })} placeholder={node.type === "domain" ? t("如 36kr.com（包含子域名）") : t("输入标签后回车")} />
        ) : node.type === "lang" ? (
          <Segmented label={t("语言")} value={node.value} onChange={(value) => onChange({ ...node, value })} options={[{ value: "zh", label: t("中文") }, { value: "en", label: t("非中文") }]} />
        ) : node.type === "age" ? (
          <div className="flex flex-wrap items-center gap-1.5 text-[12px] text-ink-600">
            {t("发布后")}
            <input type="number" min={1} max={RULE_LIMITS.maxHours} aria-label={t("小时数")} className={`${INPUT} h-7 w-20`} value={node.maxHours} onChange={(e) => onChange({ ...node, maxHours: Math.max(1, Number(e.target.value) || 1) })} />
            {t("小时内被发现")}
            {[24, 72, 168].map((h) => (
              <button key={h} type="button" onClick={() => onChange({ ...node, maxHours: h })} className="rounded px-1.5 py-0.5 text-[11px] text-accent hover:bg-brand-subtle">
                {h === 168 ? t("7 天") : t("{n} 小时", { n: h })}
              </button>
            ))}
          </div>
        ) : node.type === "score" ? (
          <div className="flex items-center gap-1.5 text-[12px] text-ink-600">
            {t("综合分")} ≥
            <input type="number" min={0} max={100} aria-label={t("最低分")} className={`${INPUT} h-7 w-16`} value={node.min ?? ""} onChange={(e) => onChange({ ...node, min: e.target.value === "" ? undefined : Number(e.target.value) })} />
            ≤
            <input type="number" min={0} max={100} aria-label={t("最高分")} className={`${INPUT} h-7 w-16`} value={node.max ?? ""} onChange={(e) => onChange({ ...node, max: e.target.value === "" ? undefined : Number(e.target.value) })} />
          </div>
        ) : null}
      </div>
    </div>
  );
}
