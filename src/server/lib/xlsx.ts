/**
 * Excel（.xlsx）读写，不依赖第三方库。
 *
 *   readXlsx   读出每个工作表的单元格文本（共享字符串、行内字符串、数字、布尔），用于导入关键词库、导入采购数据。
 *   writeXlsx  生成带表头样式、列宽、冻结首行、可点击链接的工作表，用于导出舆情数据和专报明细。
 */
import { readZip, writeZip, xmlEscape, xmlUnescape } from "./zip.ts";

export type SheetData = { name: string; rows: string[][] };

function attr(tag: string, name: string): string | null {
  const m = new RegExp(`\\b${name}="([^"]*)"`).exec(tag);
  return m ? xmlUnescape(m[1]!) : null;
}

/** 文本节点：<t>…</t>（富文本里可能有多段） */
function textOf(xml: string): string {
  let out = "";
  for (const m of xml.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>|<t\s*\/>/g)) out += xmlUnescape(m[1] ?? "");
  return out;
}

function colIndex(ref: string): number {
  let n = 0;
  for (const ch of ref.replace(/\d+$/, "")) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

export function readXlsx(buf: Buffer): SheetData[] {
  const files = readZip(buf);
  const get = (name: string) => files.get(name)?.toString("utf8") ?? null;
  const wb = get("xl/workbook.xml");
  if (!wb) throw new Error("不是 Excel 文件（缺少 workbook.xml），请另存为 .xlsx 后再导入");
  const shared: string[] = [];
  const ss = get("xl/sharedStrings.xml");
  if (ss) for (const m of ss.matchAll(/<si>([\s\S]*?)<\/si>/g)) shared.push(textOf(m[1]!));
  const rels = new Map<string, string>();
  for (const m of (get("xl/_rels/workbook.xml.rels") ?? "").matchAll(/<Relationship\b[^>]*>/g)) {
    const id = attr(m[0], "Id");
    const target = attr(m[0], "Target");
    if (id && target) rels.set(id, target.replace(/^\/?(xl\/)?/, "xl/"));
  }
  const sheets: SheetData[] = [];
  for (const m of wb.matchAll(/<sheet\b[^>]*>/g)) {
    const name = attr(m[0], "name") ?? `Sheet${sheets.length + 1}`;
    const rid = attr(m[0], "r:id");
    const path = (rid && rels.get(rid)) || `xl/worksheets/sheet${sheets.length + 1}.xml`;
    const xml = get(path);
    if (!xml) continue;
    const rows: string[][] = [];
    for (const r of xml.matchAll(/<row\b([^>]*)>([\s\S]*?)<\/row>/g)) {
      const rowNo = Number(attr(`<row ${r[1]}>`, "r") ?? rows.length + 1);
      const cells: string[] = [];
      let next = 0;
      for (const c of r[2]!.matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const head = `<c ${c[1]}>`;
        const ref = attr(head, "r");
        const idx = ref ? colIndex(ref) : next;
        next = idx + 1;
        const type = attr(head, "t");
        const body = c[2] ?? "";
        const v = /<v>([\s\S]*?)<\/v>/.exec(body)?.[1];
        let text = "";
        if (type === "s" && v !== undefined) text = shared[Number(v)] ?? "";
        else if (type === "inlineStr") text = textOf(body);
        else if (type === "b") text = v === "1" ? "TRUE" : "FALSE";
        else if (v !== undefined) text = xmlUnescape(v);
        cells[idx] = text;
      }
      rows[rowNo - 1] = Array.from(cells, (x) => x ?? "");
    }
    sheets.push({ name, rows: Array.from(rows, (x) => x ?? []) });
  }
  return sheets;
}

/* ------------------------------------------------------------------ *
 * 写
 * ------------------------------------------------------------------ */

export type XCell = string | number | null | undefined | { text: string; link: string };
export type XSheet = {
  name: string;
  columns: { header: string; width?: number; wrap?: boolean }[];
  rows: XCell[][];
  /** 表格上方的标题行（合并单元格、加粗居中） */
  title?: string;
};

function colName(i: number): string {
  let s = "";
  let n = i + 1;
  while (n > 0) {
    const r = (n - 1) % 26;
    s = String.fromCharCode(65 + r) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

/** 工作表名：最多 31 字，不能有 []:*?/\ */
export function sheetName(raw: string, used: Set<string>): string {
  let base = raw.replace(/[[\]:*?/\\]/g, " ").trim().slice(0, 31) || "Sheet";
  let name = base;
  for (let i = 2; used.has(name); i += 1) name = `${base.slice(0, 28)}(${i})`;
  used.add(name);
  return name;
}

const CELL_MAX = 32_000;

// 样式：0 普通；1 表头（加粗、浅灰底、边框、居中）；2 普通带边框；3 换行带边框；4 链接（蓝色下划线）；5 标题（加粗大字居中）
const STYLES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
<fonts count="4"><font><sz val="10.5"/><name val="宋体"/><charset val="134"/></font><font><b/><sz val="10.5"/><name val="宋体"/><charset val="134"/></font><font><u/><sz val="10.5"/><color rgb="FF1F4E9E"/><name val="宋体"/><charset val="134"/></font><font><b/><sz val="14"/><name val="宋体"/><charset val="134"/></font></fonts>
<fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FFE7ECF3"/><bgColor indexed="64"/></patternFill></fill></fills>
<borders count="2"><border><left/><right/><top/><bottom/><diagonal/></border><border><left style="thin"><color rgb="FFB8C2CF"/></left><right style="thin"><color rgb="FFB8C2CF"/></right><top style="thin"><color rgb="FFB8C2CF"/></top><bottom style="thin"><color rgb="FFB8C2CF"/></bottom><diagonal/></border></borders>
<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
<cellXfs count="6">
<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
<xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>
<xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyBorder="1" applyAlignment="1"><alignment vertical="top"/></xf>
<xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyBorder="1" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf>
<xf numFmtId="0" fontId="2" fillId="0" borderId="1" xfId="0" applyFont="1" applyBorder="1" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf>
<xf numFmtId="0" fontId="3" fillId="0" borderId="0" xfId="0" applyFont="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
</cellXfs>
<cellStyles count="1"><cellStyle name="常规" xfId="0" builtinId="0"/></cellStyles>
</styleSheet>`;

function sheetXml(s: XSheet): { xml: string; links: string[] } {
  const links: string[] = [];
  const linkRefs: { ref: string; id: string }[] = [];
  const rowsXml: string[] = [];
  let r = 0;
  const cols = s.columns;
  if (s.title) {
    r += 1;
    rowsXml.push(`<row r="${r}" ht="26" customHeight="1"><c r="A${r}" t="inlineStr" s="5"><is><t>${xmlEscape(s.title)}</t></is></c></row>`);
  }
  r += 1;
  const headerRow = r;
  rowsXml.push(
    `<row r="${r}">${cols.map((c, i) => `<c r="${colName(i)}${r}" t="inlineStr" s="1"><is><t>${xmlEscape(c.header)}</t></is></c>`).join("")}</row>`,
  );
  for (const row of s.rows) {
    r += 1;
    const cells: string[] = [];
    row.forEach((v, i) => {
      if (i >= cols.length) return;
      const ref = `${colName(i)}${r}`;
      const wrap = cols[i]?.wrap ? 3 : 2;
      if (v === null || v === undefined || v === "") {
        cells.push(`<c r="${ref}" s="${wrap}"/>`);
      } else if (typeof v === "number") {
        cells.push(Number.isFinite(v) ? `<c r="${ref}" s="${wrap}"><v>${v}</v></c>` : `<c r="${ref}" s="${wrap}"/>`);
      } else if (typeof v === "object") {
        const id = `rId${links.length + 1}`;
        links.push(v.link);
        linkRefs.push({ ref, id });
        cells.push(`<c r="${ref}" t="inlineStr" s="4"><is><t xml:space="preserve">${xmlEscape(v.text.slice(0, CELL_MAX))}</t></is></c>`);
      } else {
        // 防止表格软件把 = + - @ 开头的内容当公式（导出的是网上抓来的文字）
        const text = /^[=+\-@]/.test(v) ? `'${v}` : v;
        cells.push(`<c r="${ref}" t="inlineStr" s="${wrap}"><is><t xml:space="preserve">${xmlEscape(text.slice(0, CELL_MAX))}</t></is></c>`);
      }
    });
    rowsXml.push(`<row r="${r}">${cells.join("")}</row>`);
  }
  const lastCol = colName(Math.max(cols.length - 1, 0));
  const colsXml = cols.map((c, i) => `<col min="${i + 1}" max="${i + 1}" width="${c.width ?? 14}" customWidth="1"/>`).join("");
  const xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
<sheetViews><sheetView workbookViewId="0"><pane ySplit="${headerRow}" topLeftCell="A${headerRow + 1}" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>
<sheetFormatPr defaultRowHeight="16"/>
${colsXml ? `<cols>${colsXml}</cols>` : ""}
<sheetData>${rowsXml.join("")}</sheetData>
${s.rows.length ? `<autoFilter ref="A${headerRow}:${lastCol}${r}"/>` : ""}
${s.title ? `<mergeCells count="1"><mergeCell ref="A1:${lastCol}1"/></mergeCells>` : ""}
${linkRefs.length ? `<hyperlinks>${linkRefs.map((l) => `<hyperlink ref="${l.ref}" r:id="${l.id}"/>`).join("")}</hyperlinks>` : ""}
</worksheet>`;
  return { xml, links };
}

export function writeXlsx(sheets: XSheet[]): Buffer {
  const used = new Set<string>();
  const names = sheets.map((s) => sheetName(s.name, used));
  const entries: { name: string; data: string }[] = [];
  sheets.forEach((s, i) => {
    const { xml, links } = sheetXml(s);
    entries.push({ name: `xl/worksheets/sheet${i + 1}.xml`, data: xml });
    if (links.length) {
      entries.push({
        name: `xl/worksheets/_rels/sheet${i + 1}.xml.rels`,
        data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${links
          .map((l, k) => `<Relationship Id="rId${k + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="${xmlEscape(l)}" TargetMode="External"/>`)
          .join("")}</Relationships>`,
      });
    }
  });
  const ct = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
${sheets.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join("\n")}
</Types>`;
  const workbook = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
<sheets>${names.map((n, i) => `<sheet name="${xmlEscape(n)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join("")}</sheets>
${sheets.some((s) => s.rows.length) ? `<definedNames>${sheets
    .map((s, i) => (s.rows.length ? `<definedName name="_xlnm._FilterDatabase" localSheetId="${i}" hidden="1">'${xmlEscape(names[i]!.replace(/'/g, "''"))}'!$A$${s.title ? 2 : 1}:$${colName(Math.max(s.columns.length - 1, 0))}$${s.rows.length + (s.title ? 2 : 1)}</definedName>` : ""))
    .join("")}</definedNames>` : ""}
</workbook>`;
  const wbRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
${sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join("\n")}
<Relationship Id="rId${sheets.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`;
  const rootRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`;
  return writeZip([
    { name: "[Content_Types].xml", data: ct },
    { name: "_rels/.rels", data: rootRels },
    { name: "xl/workbook.xml", data: workbook },
    { name: "xl/_rels/workbook.xml.rels", data: wbRels },
    { name: "xl/styles.xml", data: STYLES },
    ...entries,
  ]);
}
