/**
 * 报告批量下载：选中的几份报告的 Word / Excel 打成一个 ZIP，文件名和单份下载时一样。
 * 还没生成好、生成失败、已删除的跳过；同名文件（同类型、同期号、同区间的两份）加「（2）」区分。
 */
import { writeZip, type ZipEntry } from "../lib/zip.ts";
import { getReport } from "./service.ts";
import { reportDocx, reportFileName } from "./render.ts";
import { reportXlsx } from "./exports.ts";

export type BundleFormat = "docx" | "xlsx";

export function reportsZip(ids: number[], formats: BundleFormat[]): { buf: Buffer; included: number; skipped: number } {
  const entries: ZipEntry[] = [];
  const used = new Set<string>();
  let included = 0;
  for (const id of ids) {
    const r = getReport(id);
    if (!r || r.status !== "ready" || !r.content) continue;
    included += 1;
    for (const f of formats) {
      entries.push({ name: uniqueName(reportFileName(r.content, f), used), data: f === "docx" ? reportDocx(r.content) : reportXlsx(r.content) });
    }
  }
  return { buf: writeZip(entries), included, skipped: ids.length - included };
}

function uniqueName(name: string, used: Set<string>): string {
  const dot = name.lastIndexOf(".");
  let n = name;
  for (let i = 2; used.has(n); i += 1) n = `${name.slice(0, dot)}（${i}）${name.slice(dot)}`;
  used.add(n);
  return n;
}
