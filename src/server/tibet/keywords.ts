/**
 * 关键词库：导入《西藏文旅舆情监测关键词库》Excel、《负面舆情关键词》Word，在后台增删改，再一键生成项目的关键词规则。
 *
 * 导入时按工作表名判断每一类词的用途（主体词、组合规则、景区线路词、区域词、主题词、风险词、排除规则），
 * 按表头找「关键词」「子类 / 组别」「说明 / 所在地市」「优先级」各列；景区线路词、区域词标了所在地市的，判断地市时也会用上。
 *
 * 生成规则（见 buildProjectRules）：
 *   - 本身就点明了西藏地名的词（「布达拉宫景区」「拉萨市文化和旅游局」「冬游西藏」）和组合规则：命中即收录；
 *   - 其余的主题词、风险词、业态词：和区域词组合成「(区域词) && (主题词)」，避免「冰川」「雪山」「投诉」这类通用词把全国的内容都收进来；
 *   - 排除规则原样作为排除词；
 *   - 「内部专用」的词（涉外敏感）默认不进规则，命中的内容在报告里也默认不列出。
 */
import { docxParagraphs } from "../lib/docx.ts";
import { readXlsx, type SheetData } from "../lib/xlsx.ts";
import { readZip } from "../lib/zip.ts";
import { isExpression, parseExpression, RULE_LIMITS } from "../collect/matcher.ts";
import { detectRegions } from "./regions.ts";
import { REGIONS, REGION_FULL, type KeywordCategory, type KeywordLibrary, type KeywordRole, type KeywordTerm, type Region } from "../../shared/types.ts";

/* ------------------------------------------------------------------ *
 * 导入
 * ------------------------------------------------------------------ */

function roleOfSheet(name: string): KeywordRole | null {
  if (/总览|说明|目录|对照|规则串/.test(name)) return null;
  if (/排除|消歧/.test(name)) return "exclude";
  if (/组合/.test(name)) return "combo";
  if (/主体/.test(name)) return "subject";
  if (/风险|负面|敏感/.test(name)) return "risk";
  if (/区域|地名|语言|变体|行政/.test(name)) return "region";
  if (/景区|线路|产品/.test(name)) return "scenic";
  return "topic";
}

/** 说明里写的地市：「拉萨市 · 2013年评定」「日喀则市辖县」「阿里地区」 */
export function regionOfNote(note: string): Region | null {
  for (const r of REGIONS) if (note.includes(REGION_FULL[r]) || note.startsWith(r)) return r;
  return null;
}

function findHeader(rows: string[][]): { row: number; term: number; group: number; note: number; priority: number } | null {
  for (let i = 0; i < Math.min(rows.length, 5); i += 1) {
    const r = rows[i] ?? [];
    const term = r.findIndex((c) => /关键词|组合模板|排除规则|规则串/.test(c ?? ""));
    if (term < 0) continue;
    const idx = (re: RegExp) => r.findIndex((c, k) => k !== term && re.test(c ?? ""));
    return { row: i, term, group: idx(/子类|组别|类别|分组/), note: idx(/说明|所在地市|用途|理由|指向|备注/), priority: idx(/优先级/) };
  }
  return null;
}

/** 排除规则：「-(…)」开头的去掉开头的「-」；「@帐户名」之类的占位行跳过 */
function cleanExcludeRule(v: string): string | null {
  const t = v.trim();
  if (!t || /帐户名|账户名|账号名/.test(t)) return null;
  return t.replace(/^[-－]\s*(?=[(（])/, "");
}

function sheetCategory(sheet: SheetData, used: Set<string>): KeywordCategory | null {
  const role = roleOfSheet(sheet.name);
  if (!role) return null;
  const head = findHeader(sheet.rows);
  if (!head) return null;
  const terms: KeywordTerm[] = [];
  const seen = new Set<string>();
  const push = (raw: string, group: string, note: string, priority: string) => {
    // 导出的表格为防公式注入，= + - @ 开头的格子前面加了「'」，导回来时去掉
    let term = raw.replace(/\s+/g, " ").trim().replace(/^'(?=[=+\-@])/, "").replace(/^@/, "");
    if (role === "exclude") {
      const r = cleanExcludeRule(term);
      if (!r) return;
      term = r;
    }
    if (!term || seen.has(term)) return;
    if (isExpression(term)) {
      try {
        parseExpression(term);
      } catch {
        return;
      }
    } else if (term.length > RULE_LIMITS.entryLength) return;
    seen.add(term);
    terms.push({ term, group, note, priority, region: role === "region" || role === "scenic" || role === "subject" ? regionOfNote(note) : null });
  };
  for (const r of sheet.rows.slice(head.row + 1)) {
    const cell = (r[head.term] ?? "").trim();
    if (!cell) continue;
    const group = head.group >= 0 ? (r[head.group] ?? "").trim() : "";
    const note = head.note >= 0 ? (r[head.note] ?? "").trim() : "";
    const priority = head.priority >= 0 ? (r[head.priority] ?? "").trim() : "";
    // 「关键词串」一格里有多个词：西藏旅游、西藏游玩、……
    const parts = !isExpression(cell) && /[、，,；;]/.test(cell) ? cell.split(/[、，,；;]/) : [cell];
    for (const p of parts) push(p, group, note, priority);
  }
  if (!terms.length) return null;
  const name = sheet.name.replace(/^\d+\s*/, "").trim() || sheet.name;
  let id = `c-${sheet.name.replace(/[^\p{L}\p{N}]/gu, "").slice(0, 20)}`;
  for (let i = 2; used.has(id); i += 1) id = `${id}-${i}`;
  used.add(id);
  return { id, name, role, enabled: true, terms };
}

const HEADING_RE = /^([一二三四五六七八九十百]+)、\s*(.+)$/;

function roleOfHeading(h: string, fallback: KeywordRole): KeywordRole {
  // 负面词表里只有明确不是风险词的小节才改用途（「景区运营管理类」「交通出行类」仍是负面词）
  if (/地域|区域|地名/.test(h)) return "region";
  if (/文旅主体|主体关键词|景区名称/.test(h)) return "scenic";
  if (/节日|民俗|政策与活动|生态与文化|服务与管理/.test(h)) return "topic";
  if (/负面|风险|安全|乱象|纠纷|投诉|突发|敏感|虚假|预警/.test(h)) return "risk";
  return fallback;
}

/** Word 词表：「一、交通出行类」下面一段用顿号隔开的词；「• 西藏、拉萨」这样的列表也认 */
function docCategories(paragraphs: string[], docName: string, used: Set<string>): KeywordCategory[] {
  const defaultRole: KeywordRole = /负面|风险/.test(docName) ? "risk" : "topic";
  const byRole = new Map<KeywordRole, KeywordCategory>();
  let heading = "";
  for (const p of paragraphs) {
    const h = HEADING_RE.exec(p);
    if (h && !/[、，]/.test(h[2]!)) {
      heading = h[2]!.trim();
      continue;
    }
    if (!/[、，,]/.test(p) && !/^[•·●]/.test(p)) {
      if (p.length <= 20) heading = p.replace(/^[•·●]\s*/, "").trim();
      continue;
    }
    if (/^https?:\/\//.test(p)) continue;
    const role = roleOfHeading(heading, defaultRole);
    let cat = byRole.get(role);
    if (!cat) {
      let id = `d-${docName.replace(/[^\p{L}\p{N}]/gu, "").slice(0, 12)}-${role}`;
      for (let i = 2; used.has(id); i += 1) id = `${id}-${i}`;
      used.add(id);
      cat = { id, name: `${docName}（${role === "risk" ? "负面词" : role === "region" ? "区域词" : role === "scenic" ? "景区名称" : "主题词"}）`, role, enabled: true, terms: [] };
      byRole.set(role, cat);
    }
    for (const raw of p.replace(/^[•·●]\s*/, "").split(/[、，,；;]/)) {
      const term = raw.replace(/\s+/g, " ").trim();
      if (!term || term.length > RULE_LIMITS.entryLength || cat.terms.some((t) => t.term === term)) continue;
      cat.terms.push({ term, group: heading, note: "", priority: "", region: null });
    }
  }
  return [...byRole.values()].filter((c) => c.terms.length);
}

/** 解析上传的关键词文件（.xlsx 或 .docx） */
export function parseKeywordFile(buf: Buffer, fileName: string, existingIds: string[] = []): KeywordCategory[] {
  const used = new Set(existingIds);
  if (/\.docx$/i.test(fileName)) {
    const name = fileName.replace(/\.docx$/i, "").replace(/^.*[\\/]/, "").slice(0, 20) || "Word 词表";
    return docCategories(docxParagraphs(readZip(buf)), name, used);
  }
  if (!/\.xlsx$/i.test(fileName)) throw new Error("只支持 .xlsx（Excel）和 .docx（Word）文件；.xls / .doc 请先另存为新格式");
  const out: KeywordCategory[] = [];
  for (const sheet of readXlsx(buf)) {
    const c = sheetCategory(sheet, used);
    if (c) out.push(c);
  }
  if (!out.length) throw new Error("没有在文件里找到词表：每个工作表要有「关键词」（或「组合模板」「排除规则」）这一列");
  return out;
}

/** 导入：replace 替换整个词库；merge 同名类别替换、新类别追加 */
export function mergeLibrary(lib: KeywordLibrary, cats: KeywordCategory[], mode: "replace" | "merge", name: string): KeywordLibrary {
  const now = new Date().toISOString();
  if (mode === "replace") return { name, importedAt: now, updatedAt: now, categories: cats };
  const out = [...lib.categories];
  for (const c of cats) {
    const i = out.findIndex((x) => x.name === c.name);
    if (i >= 0) out[i] = { ...c, id: out[i]!.id };
    else out.push(c);
  }
  return { name: lib.name || name, importedAt: now, updatedAt: now, categories: out };
}

/* ------------------------------------------------------------------ *
 * 校验（后台编辑后保存）
 * ------------------------------------------------------------------ */

const ROLES = new Set<KeywordRole>(["subject", "scenic", "region", "combo", "topic", "risk", "exclude"]);

export function cleanLibrary(raw: unknown): KeywordLibrary {
  if (!raw || typeof raw !== "object") throw new Error("关键词库格式不对");
  const o = raw as Record<string, unknown>;
  const cats: KeywordCategory[] = [];
  const ids = new Set<string>();
  for (const v of Array.isArray(o.categories) ? o.categories : []) {
    if (!v || typeof v !== "object") continue;
    const c = v as Record<string, unknown>;
    const name = String(c.name ?? "").trim().slice(0, 40);
    const role = ROLES.has(c.role as KeywordRole) ? (c.role as KeywordRole) : "topic";
    if (!name) continue;
    let id = String(c.id ?? "").trim().slice(0, 40) || `c-${cats.length + 1}`;
    for (let i = 2; ids.has(id); i += 1) id = `${id}-${i}`;
    ids.add(id);
    const terms: KeywordTerm[] = [];
    const seen = new Set<string>();
    for (const t of Array.isArray(c.terms) ? c.terms : []) {
      const x = (t && typeof t === "object" ? t : { term: t }) as Record<string, unknown>;
      const term = String(x.term ?? "").replace(/\s+/g, " ").trim();
      if (!term || seen.has(term)) continue;
      if (isExpression(term)) {
        try {
          parseExpression(term);
        } catch (err) {
          throw new Error(`「${name}」：${err instanceof Error ? err.message : String(err)}`);
        }
        if (term.length > RULE_LIMITS.exprLength) throw new Error(`「${name}」里的规则「${term.slice(0, 20)}…」太长`);
      } else if (term.length > RULE_LIMITS.entryLength) throw new Error(`「${name}」里的词「${term.slice(0, 20)}…」太长（最多 ${RULE_LIMITS.entryLength} 字）`);
      seen.add(term);
      const region = typeof x.region === "string" && (REGIONS as readonly string[]).includes(x.region) ? (x.region as Region) : null;
      terms.push({ term, group: String(x.group ?? "").slice(0, 30), note: String(x.note ?? "").slice(0, 100), priority: String(x.priority ?? "").slice(0, 10), region });
      if (terms.length > 5000) throw new Error(`「${name}」词太多（每类最多 5000 个）`);
    }
    cats.push({ id, name, role, enabled: c.enabled !== false, terms });
    if (cats.length > 60) throw new Error("最多 60 个类别");
  }
  return { name: String(o.name ?? "").slice(0, 60), importedAt: typeof o.importedAt === "string" ? o.importedAt : null, updatedAt: null, categories: cats };
}

/* ------------------------------------------------------------------ *
 * 用途：地市词、风险标签、生成项目规则
 * ------------------------------------------------------------------ */

export const isInternal = (t: KeywordTerm) => /内部/.test(t.priority);

/** 关键词库里标了所在地市的词（判断地市时和内置地名一起用） */
export function libraryRegionTerms(lib: KeywordLibrary): Partial<Record<Region, string[]>> {
  const out: Partial<Record<Region, string[]>> = {};
  for (const c of lib.categories) {
    if (!c.enabled) continue;
    for (const t of c.terms) if (t.region && !isExpression(t.term)) (out[t.region] ??= []).push(t.term);
  }
  return out;
}

/** 风险词：词 → 风险子类（「市场秩序」「旅游安全」……）；internal 是「内部专用」的子类 */
export function libraryRiskTerms(lib: KeywordLibrary): { terms: { term: string; group: string }[]; internal: Set<string> } {
  const terms: { term: string; group: string }[] = [];
  const internal = new Set<string>();
  for (const c of lib.categories) {
    if (!c.enabled || c.role !== "risk") continue;
    for (const t of c.terms) {
      if (isExpression(t.term)) continue;
      const group = t.group || c.name;
      terms.push({ term: t.term, group });
      if (isInternal(t)) internal.add(group);
    }
  }
  return { terms, internal };
}

/** 生成规则时总会加上的文旅通用词 */
export const TOURISM_WORDS = [
  "旅游", "文旅", "游客", "旅客", "景区", "景点", "旅行", "旅行社", "导游", "自驾", "攻略", "打卡", "门票", "民宿", "酒店", "游玩", "出游",
  "观光", "徒步", "露营", "非遗", "文物", "博物馆", "演出", "节庆", "文化", "研学", "冬游", "避雷", "踩坑",
];

export type BuildOptions = {
  /** 包含「内部专用」的词（默认不包含） */
  includeInternal?: boolean;
  /** 只用某个地市：生成地市项目时用 */
  region?: Region | null;
};

export type GeneratedRules = { keywords: string[]; mustWords: string[]; excludeWords: string[]; searchQueries: string[]; stats: { standalone: number; combined: number; exclude: number } };

const or = (list: string[]) => `(${list.map((t) => (isExpression(t) ? `(${t})` : t)).join(" || ")})`;

/** 把词表按长度切成几段（每段的规则串不超过限额） */
function chunk(list: string[], budget: number): string[][] {
  const out: string[][] = [];
  let cur: string[] = [];
  let len = 0;
  for (const t of list) {
    if (cur.length && len + t.length + 4 > budget) {
      out.push(cur);
      cur = [];
      len = 0;
    }
    cur.push(t);
    len += t.length + 4;
  }
  if (cur.length) out.push(cur);
  return out;
}

export function buildProjectRules(lib: KeywordLibrary, opts: BuildOptions = {}): GeneratedRules {
  const uniq = (list: string[]) => [...new Set(list.map((t) => t.trim()).filter(Boolean))];
  const enabled = lib.categories.filter((c) => c.enabled);
  const usable = (t: KeywordTerm) => opts.includeInternal || !isInternal(t);
  const regionOk = (t: KeywordTerm) => !opts.region || t.region === opts.region || (!t.region && detectRegions({ title: t.term }).regions.includes(opts.region));

  // 区域词：关键词库的区域词（地市项目只用这个地市的）
  const regionWords = uniq(
    enabled
      .filter((c) => c.role === "region")
      .flatMap((c) => c.terms)
      .filter((t) => !isExpression(t.term) && (!opts.region || t.region === opts.region || detectRegions({ title: t.term }).regions.includes(opts.region)))
      .map((t) => t.term),
  );
  if (opts.region) regionWords.unshift(opts.region, REGION_FULL[opts.region]);
  const regions = uniq(regionWords.length ? regionWords : ["西藏", "西藏自治区"]);

  // 自带地名的词、组合规则：命中即收录
  const standalone: string[] = [];
  const generic: string[] = [];
  for (const c of enabled) {
    if (c.role === "exclude" || c.role === "region") continue;
    for (const t of c.terms) {
      if (!usable(t)) continue;
      if (c.role === "combo") {
        if (!opts.region || regionOk(t)) standalone.push(t.term);
        continue;
      }
      if (isExpression(t.term)) {
        if (!opts.region) standalone.push(t.term);
        continue;
      }
      const placed = t.region !== null || detectRegions({ title: t.term }).region !== null;
      if (placed && (c.role === "subject" || c.role === "scenic" || c.role === "topic")) {
        if (regionOk(t)) standalone.push(t.term);
      } else generic.push(t.term);
    }
  }
  const topics = uniq([...TOURISM_WORDS, ...generic]);
  const regionExpr = or(regions);
  const budget = RULE_LIMITS.exprLength - regionExpr.length - 10;
  const combined = chunk(topics, budget).map((part) => `${regionExpr} && ${or(part)}`);
  const exclude = uniq(enabled.filter((c) => c.role === "exclude").flatMap((c) => c.terms.filter(usable).map((t) => t.term)));
  const keywords = uniq([...standalone, ...combined]).slice(0, RULE_LIMITS.entries);

  // 搜索词：地市 + 旅游、重点景区、常见风险组合、日常监测词
  const queries: string[] = [];
  const add = (q: string) => {
    if (q && !queries.includes(q) && queries.length < 40) queries.push(q);
  };
  if (opts.region) {
    for (const w of ["旅游", "文旅", "景区", "游客", "避雷", "投诉"]) add(`${opts.region} ${w}`);
    for (const s of standalone.filter((t) => !isExpression(t)).slice(0, 20)) add(s);
  } else {
    for (const w of ["西藏旅游", "西藏文旅", "冬游西藏", "西藏 游客", "西藏 景区"]) add(w);
    for (const r of REGIONS) add(`${r} 旅游`);
    for (const s of ["布达拉宫", "大昭寺", "纳木错", "珠峰", "羊卓雍措", "巴松措", "冈仁波齐", "雅鲁藏布大峡谷", "林芝桃花", "318 川藏线"]) add(s);
    for (const w of ["西藏旅游 投诉", "西藏 宰客", "西藏 避雷", "拉萨 避雷", "西藏 强制购物", "西藏 高反", "西藏 旅行社"]) add(w);
    const daily = enabled.filter((c) => c.role === "topic" && /日常/.test(c.name)).flatMap((c) => c.terms.map((t) => t.term));
    for (const d of daily) add(d);
  }
  return {
    keywords,
    mustWords: [],
    excludeWords: exclude.slice(0, RULE_LIMITS.entries),
    searchQueries: queries.slice(0, RULE_LIMITS.queries),
    stats: { standalone: keywords.length - combined.length, combined: combined.length, exclude: exclude.length },
  };
}
