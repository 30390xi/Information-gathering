/**
 * Word（.docx）生成，不依赖第三方库。版式按党政机关公文习惯：A4、上 37 毫米 / 下 35 / 左 28 / 右 26 毫米页边距，
 * 正文仿宋三号、首行缩进两字，一级标题黑体、二级标题楷体，表格宋体五号，页脚居中页码「— 1 —」。
 * WPS 和 Microsoft Word 都能直接打开；电脑上没有方正小标宋、仿宋_GB2312 等字体时会自动用相近的字体显示。
 */
import { writeZip, xmlEscape } from "./zip.ts";

export type FontKey = "song" | "fang" | "hei" | "kai" | "xbs";
const FONT: Record<FontKey, string> = { song: "宋体", fang: "仿宋_GB2312", hei: "黑体", kai: "楷体_GB2312", xbs: "方正小标宋简体" };

export type Run = { text: string; bold?: boolean; color?: string; size?: number; font?: FontKey; link?: string; underline?: boolean };
export type Para = {
  kind: "p";
  runs: Run[];
  align?: "left" | "center" | "right" | "both";
  /** 首行缩进两字 */
  indent?: boolean;
  /** 段前、段后（磅） */
  before?: number;
  after?: number;
  /** 固定行距（磅），默认 28 磅 */
  line?: number;
  /** red：下面一条红线（报头）；rule：上下各一条细线（报送栏）；top：上面一条细线 */
  border?: "red" | "rule" | "top";
  keepNext?: boolean;
  pageBreakBefore?: boolean;
};
export type CellValue = string | number | null | undefined | { text: string; link?: string; bold?: boolean };
export type Table = { kind: "table"; widths: number[]; header: string[]; rows: CellValue[][]; size?: number; align?: ("left" | "center")[] };
export type Block = Para | Table | { kind: "pagebreak" };

/** 正文段落的快捷写法 */
export const P = (text: string, opts: Partial<Omit<Para, "kind" | "runs">> & { run?: Omit<Run, "text"> } = {}): Para => {
  const { run, ...rest } = opts;
  return { kind: "p", runs: [{ text, font: "fang", size: 16, ...run }], indent: true, align: "both", ...rest };
};

const PAGE_W = 11906;
const MARGIN = { top: 2098, bottom: 1984, left: 1588, right: 1474 };
const TEXT_W = PAGE_W - MARGIN.left - MARGIN.right;

type Ctx = { links: string[] };

function linkId(ctx: Ctx, url: string): string {
  ctx.links.push(url);
  return `rIdL${ctx.links.length}`;
}

function runXml(r: Run, ctx: Ctx): string {
  const font = FONT[r.font ?? "fang"];
  const size = Math.round((r.size ?? 16) * 2);
  // 子元素顺序要符合 OOXML 规范（rFonts → b → color → sz → u），否则 Word 会提示「内容有问题」
  const props = [
    `<w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:eastAsia="${font}" w:cs="Times New Roman"/>`,
    r.bold ? "<w:b/><w:bCs/>" : "",
    r.link ? `<w:color w:val="1F4E9E"/>` : r.color ? `<w:color w:val="${r.color}"/>` : "",
    `<w:sz w:val="${size}"/><w:szCs w:val="${size}"/>`,
    r.link || r.underline ? `<w:u w:val="single"/>` : "",
  ].join("");
  // 换行用 <w:br/>
  const parts = r.text.split("\n").map((t) => `<w:t xml:space="preserve">${xmlEscape(t)}</w:t>`);
  const body = `<w:r><w:rPr>${props}</w:rPr>${parts.join("<w:br/>")}</w:r>`;
  return r.link && /^https?:\/\//i.test(r.link) ? `<w:hyperlink r:id="${linkId(ctx, r.link)}" w:history="1">${body}</w:hyperlink>` : body;
}

function paraXml(p: Para, ctx: Ctx): string {
  const line = Math.round((p.line ?? 28) * 20);
  const border =
    p.border === "red"
      ? `<w:pBdr><w:bottom w:val="single" w:sz="18" w:space="4" w:color="C00000"/></w:pBdr>`
      : p.border === "rule"
        ? `<w:pBdr><w:top w:val="single" w:sz="6" w:space="2" w:color="000000"/><w:bottom w:val="single" w:sz="6" w:space="2" w:color="000000"/></w:pBdr>`
        : p.border === "top"
          ? `<w:pBdr><w:top w:val="single" w:sz="6" w:space="2" w:color="000000"/></w:pBdr>`
          : "";
  const ppr = [
    p.keepNext ? "<w:keepNext/>" : "",
    p.pageBreakBefore ? "<w:pageBreakBefore/>" : "",
    border,
    `<w:spacing w:before="${Math.round((p.before ?? 0) * 20)}" w:after="${Math.round((p.after ?? 0) * 20)}" w:line="${line}" w:lineRule="exact"/>`,
    p.indent ? `<w:ind w:firstLineChars="200" w:firstLine="640"/>` : "",
    `<w:jc w:val="${p.align ?? "both"}"/>`,
  ].join("");
  return `<w:p><w:pPr>${ppr}</w:pPr>${p.runs.map((r) => runXml(r, ctx)).join("")}</w:p>`;
}

function cellText(v: CellValue): { text: string; link?: string; bold?: boolean } {
  if (v === null || v === undefined) return { text: "" };
  if (typeof v === "object") return v;
  return { text: String(v) };
}

function tableXml(t: Table, ctx: Ctx): string {
  const total = t.widths.reduce((a, b) => a + b, 0) || 1;
  const widths = t.widths.map((w) => Math.floor((w / total) * TEXT_W));
  const size = t.size ?? 10.5;
  const cell = (v: CellValue, i: number, header: boolean) => {
    const c = cellText(v);
    const align = header ? "center" : t.align?.[i] ?? "left";
    const runs: Run[] = [{ text: c.text, font: header ? "hei" : "song", size, bold: c.bold, ...(c.link ? { link: c.link } : {}) }];
    return `<w:tc><w:tcPr><w:tcW w:w="${widths[i]}" w:type="dxa"/>${header ? `<w:shd w:val="clear" w:color="auto" w:fill="EDEFF3"/>` : ""}<w:vAlign w:val="center"/></w:tcPr>${paraXml(
      { kind: "p", runs, align, line: Math.max(size * 1.45, 15), indent: false },
      ctx,
    )}</w:tc>`;
  };
  const rows = [
    `<w:tr><w:trPr><w:tblHeader/><w:cantSplit/></w:trPr>${t.header.map((h, i) => cell(h, i, true)).join("")}</w:tr>`,
    ...t.rows.map((r) => `<w:tr><w:trPr><w:cantSplit/></w:trPr>${t.header.map((_, i) => cell(r[i], i, false)).join("")}</w:tr>`),
  ];
  const b = `w:val="single" w:sz="4" w:space="0" w:color="000000"`;
  return `<w:tbl><w:tblPr><w:tblW w:w="${TEXT_W}" w:type="dxa"/><w:jc w:val="center"/><w:tblBorders><w:top ${b}/><w:left ${b}/><w:bottom ${b}/><w:right ${b}/><w:insideH ${b}/><w:insideV ${b}/></w:tblBorders><w:tblLayout w:type="fixed"/><w:tblCellMar><w:left w:w="80" w:type="dxa"/><w:right w:w="80" w:type="dxa"/></w:tblCellMar></w:tblPr><w:tblGrid>${widths
    .map((w) => `<w:gridCol w:w="${w}"/>`)
    .join("")}</w:tblGrid>${rows.join("")}</w:tbl>${paraXml({ kind: "p", runs: [{ text: "" }], line: 12, indent: false }, ctx)}`;
}

const STYLES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
<w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Times New Roman" w:eastAsia="仿宋_GB2312" w:hAnsi="Times New Roman" w:cs="Times New Roman"/><w:kern w:val="2"/><w:sz w:val="32"/><w:szCs w:val="32"/><w:lang w:val="en-US" w:eastAsia="zh-CN"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:widowControl w:val="0"/><w:jc w:val="both"/></w:pPr></w:pPrDefault></w:docDefaults>
<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>
<w:style w:type="table" w:default="1" w:styleId="TableNormal"><w:name w:val="Normal Table"/><w:tblPr><w:tblInd w:w="0" w:type="dxa"/><w:tblCellMar><w:top w:w="0" w:type="dxa"/><w:left w:w="108" w:type="dxa"/><w:bottom w:w="0" w:type="dxa"/><w:right w:w="108" w:type="dxa"/></w:tblCellMar></w:tblPr></w:style>
</w:styles>`;

const FOOTER = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:ftr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r><w:rPr><w:rFonts w:ascii="宋体" w:hAnsi="宋体" w:eastAsia="宋体"/><w:sz w:val="28"/></w:rPr><w:t xml:space="preserve">— </w:t></w:r><w:r><w:rPr><w:rFonts w:ascii="宋体" w:hAnsi="宋体" w:eastAsia="宋体"/><w:sz w:val="28"/></w:rPr><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:rPr><w:rFonts w:ascii="宋体" w:hAnsi="宋体" w:eastAsia="宋体"/><w:sz w:val="28"/></w:rPr><w:instrText xml:space="preserve"> PAGE </w:instrText></w:r><w:r><w:rPr><w:rFonts w:ascii="宋体" w:hAnsi="宋体" w:eastAsia="宋体"/><w:sz w:val="28"/></w:rPr><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:rPr><w:rFonts w:ascii="宋体" w:hAnsi="宋体" w:eastAsia="宋体"/><w:sz w:val="28"/></w:rPr><w:t>1</w:t></w:r><w:r><w:rPr><w:rFonts w:ascii="宋体" w:hAnsi="宋体" w:eastAsia="宋体"/><w:sz w:val="28"/></w:rPr><w:fldChar w:fldCharType="end"/></w:r><w:r><w:rPr><w:rFonts w:ascii="宋体" w:hAnsi="宋体" w:eastAsia="宋体"/><w:sz w:val="28"/></w:rPr><w:t xml:space="preserve"> —</w:t></w:r></w:p></w:ftr>`;

export function writeDocx(blocks: Block[], meta: { title: string; author?: string }): Buffer {
  const ctx: Ctx = { links: [] };
  const body = blocks
    .map((b) => (b.kind === "p" ? paraXml(b, ctx) : b.kind === "table" ? tableXml(b, ctx) : `<w:p><w:r><w:br w:type="page"/></w:r></w:p>`))
    .join("\n");
  const doc = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
<w:body>
${body}
<w:sectPr><w:footerReference w:type="default" r:id="rIdFooter"/><w:pgSz w:w="${PAGE_W}" w:h="16838"/><w:pgMar w:top="${MARGIN.top}" w:right="${MARGIN.right}" w:bottom="${MARGIN.bottom}" w:left="${MARGIN.left}" w:header="851" w:footer="992" w:gutter="0"/><w:docGrid w:type="lines" w:linePitch="579"/></w:sectPr>
</w:body>
</w:document>`;
  const rels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rIdStyles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
<Relationship Id="rIdFooter" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footer" Target="footer1.xml"/>
${ctx.links.map((l, i) => `<Relationship Id="rIdL${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="${xmlEscape(l)}" TargetMode="External"/>`).join("\n")}
</Relationships>`;
  const now = new Date().toISOString().replace(/\.\d+Z$/, "Z");
  const core = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><dc:title>${xmlEscape(meta.title)}</dc:title><dc:creator>${xmlEscape(meta.author ?? "舆情监测系统")}</dc:creator><dcterms:created xsi:type="dcterms:W3CDTF">${now}</dcterms:created><dcterms:modified xsi:type="dcterms:W3CDTF">${now}</dcterms:modified></cp:coreProperties>`;
  return writeZip([
    {
      name: "[Content_Types].xml",
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/><Override PartName="/word/footer1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml"/><Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/></Types>`,
    },
    {
      name: "_rels/.rels",
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/></Relationships>`,
    },
    { name: "word/document.xml", data: doc },
    { name: "word/styles.xml", data: STYLES },
    { name: "word/footer1.xml", data: FOOTER },
    { name: "word/_rels/document.xml.rels", data: rels },
    { name: "docProps/core.xml", data: core },
  ]);
}

/** 读出 .docx 正文的段落文字（导入《负面舆情关键词》这类 Word 词表用） */
export function docxParagraphs(files: Map<string, Buffer>): string[] {
  const xml = files.get("word/document.xml")?.toString("utf8");
  if (!xml) throw new Error("不是 Word 文件（缺少 document.xml），请另存为 .docx 后再导入");
  const out: string[] = [];
  for (const m of xml.matchAll(/<w:p[ >][\s\S]*?<\/w:p>/g)) {
    let t = "";
    for (const r of m[0].matchAll(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>|<w:tab\/>/g)) t += r[1] !== undefined ? r[1] : " ";
    const text = t.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&").trim();
    if (text) out.push(text);
  }
  return out;
}
