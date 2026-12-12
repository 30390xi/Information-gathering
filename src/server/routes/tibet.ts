/**
 * 西藏文旅专项的管理接口：专项设置（口径、报头、官方媒体库、地市词）、关键词库（导入、编辑、生成项目规则）、
 * 内容标注的人工修改、报告（日报 / 周报 / 月报 / 专报，导出 Word / Excel）、地市每日数据导出、数据导入、补采历史。
 *
 * 上传文件的接口（/api/upload/*）直接收文件内容（请求体就是文件），文件名放在 ?name= 里，最大 30 MB。
 */
import type { Context, Hono } from "hono";
import { getProject, listProjects, createProject, updateProject, validateProjectInput, toProjectViews, beijingDay } from "../collect/projects.ts";
import { previewRule, rematchProject, runProject } from "../collect/runner.ts";
import { DEFAULT_MEDIA } from "../tibet/media.ts";
import { getKeywordLibrary, getTibetSettings, saveKeywordLibrary, tagsVersion, updateTibetSettings } from "../tibet/settings.ts";
import { buildProjectRules, cleanLibrary, mergeLibrary, parseKeywordFile } from "../tibet/keywords.ts";
import { kickTagging, patchItemTags, pendingTagCount, type TagPatch } from "../tibet/enrich.ts";
import { createReport, deleteReport, deleteReports, getReport, listReports, parseReportRequest, regenerateReport, ReportStateError, updateReport } from "../report/service.ts";
import { reportDocx, reportFileName } from "../report/render.ts";
import { regionDailyXlsx, reportXlsx } from "../report/exports.ts";
import { reportsZip } from "../report/bundle.ts";
import { cleanIds } from "../manage.ts";
import { importItems, parseImportFile, type ImportField } from "../collect/import.ts";
import { cancelBackfill, createBackfill, deleteBackfill, listBackfills, resumeBackfill } from "../collect/official.ts";
import { xlsxResponse } from "./admin.ts";
import { REGIONS, isRegion, type ReportKind } from "../../shared/types.ts";

async function body(c: Context): Promise<Record<string, unknown>> {
  const v = await c.req.json().catch(() => null);
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function fail(c: Context, err: unknown, status: 400 | 404 | 409 = 400): Response {
  return c.json({ error: err instanceof Error ? err.message : String(err) }, status);
}

const idParam = (c: Context) => {
  const n = Number(c.req.param("id"));
  return Number.isInteger(n) && n > 0 ? n : 0;
};

async function upload(c: Context): Promise<{ buf: Buffer; name: string }> {
  const name = (c.req.query("name") ?? "").trim().slice(0, 200);
  if (!name) throw new Error("缺少文件名");
  const buf = Buffer.from(await c.req.arrayBuffer());
  if (!buf.length) throw new Error("文件是空的");
  return { buf, name };
}

const isDay = (v: unknown): v is string => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v);

function projectIdsParam(v: string | undefined): number[] | null {
  if (!v) return null;
  const ids = v.split(",").map(Number).filter((n) => Number.isInteger(n) && n > 0);
  return ids.length ? ids : null;
}

export function registerTibetRoutes(app: Hono): void {
  /* ---------- 专项设置 ---------- */
  app.get("/api/tibet/settings", (c) =>
    c.json({ settings: getTibetSettings(), defaultMedia: DEFAULT_MEDIA, tagging: { version: tagsVersion(), pending: pendingTagCount() } }),
  );

  app.put("/api/tibet/settings", async (c) => {
    try {
      const next = updateTibetSettings(await body(c));
      // 改了媒体库、地市词：已有内容在后台重新标注
      kickTagging();
      return c.json(next);
    } catch (err) {
      return fail(c, err);
    }
  });

  /* ---------- 关键词库 ---------- */
  app.get("/api/tibet/keywords", (c) => c.json(getKeywordLibrary()));

  app.put("/api/tibet/keywords", async (c) => {
    try {
      const lib = cleanLibrary(await body(c));
      const saved = saveKeywordLibrary({ ...lib, importedAt: getKeywordLibrary().importedAt });
      kickTagging();
      return c.json(saved);
    } catch (err) {
      return fail(c, err);
    }
  });

  /** 上传 .xlsx / .docx 词表：mode = replace（替换整个词库）| merge（同名类别替换、新类别追加） */
  app.post("/api/upload/keywords", async (c) => {
    try {
      const { buf, name } = await upload(c);
      const lib = getKeywordLibrary();
      const cats = parseKeywordFile(buf, name, lib.categories.map((x) => x.id));
      const mode = c.req.query("mode") === "merge" ? "merge" : "replace";
      const saved = saveKeywordLibrary(mergeLibrary(lib, cats, mode, name.replace(/\.(xlsx|docx)$/i, "")));
      kickTagging();
      return c.json(saved);
    } catch (err) {
      return fail(c, err);
    }
  });

  /** 按关键词库生成项目规则，并用最近 30 天已入库的内容试一遍 */
  app.post("/api/tibet/keywords/rules", async (c) => {
    try {
      const b = await body(c);
      const region = isRegion(b.region) ? b.region : null;
      const rules = buildProjectRules(getKeywordLibrary(), { includeInternal: b.includeInternal === true, region });
      const preview = previewRule({ keywords: rules.keywords, mustWords: rules.mustWords, excludeWords: rules.excludeWords }, 30);
      return c.json({ rules, preview: { scanned: preview.scanned, matched: preview.matched, samples: preview.samples.slice(0, 10) } });
    } catch (err) {
      return fail(c, err);
    }
  });

  /**
   * 应用到项目：projectId 为空时新建「西藏文旅（全域）」；regions = true 时同时为七地市各建（或更新）一个项目。
   * 已有项目只替换主体词、限定词、排除词和搜索词，其它设置不动；保存后用新规则重新匹配最近 30 天的内容并立即采集一轮。
   */
  app.post("/api/tibet/keywords/apply", async (c) => {
    try {
      const b = await body(c);
      const lib = getKeywordLibrary();
      if (!lib.categories.length) throw new Error("关键词库是空的，先导入关键词库");
      const includeInternal = b.includeInternal === true;
      const upsert = (name: string, description: string, projectId: number | null, region: (typeof REGIONS)[number] | null) => {
        const r = buildProjectRules(lib, { includeInternal, region });
        const prev = projectId ? getProject(projectId) : listProjects().find((p) => p.name === name) ?? null;
        const fields = { keywords: r.keywords, mustWords: r.mustWords, excludeWords: r.excludeWords, searchQueries: r.searchQueries };
        const p = prev ? updateProject(prev.id, validateProjectInput({ ...prev, ...fields }, prev)) : createProject(validateProjectInput({ name, description, ...fields }));
        rematchProject(p.id, 30);
        if (p.enabled) void runProject(p.id, "manual");
        return p.id;
      };
      const ids: number[] = [];
      const mainId = Number(b.projectId) || null;
      ids.push(upsert(typeof b.name === "string" && b.name.trim() ? b.name.trim().slice(0, 40) : "西藏文旅（全域）", "西藏自治区文化和旅游舆情监测：全区文旅相关的正面、负面信息。", mainId, null));
      if (b.regions === true) {
        for (const r of REGIONS) ids.push(upsert(`${r === "阿里" ? "阿里地区" : `${r}市`}文旅`, `西藏${r === "阿里" ? "阿里地区" : `${r}市`}文化旅游舆情监测。`, null, r));
      }
      return c.json({ projects: toProjectViews(ids.map((id) => getProject(id)!).filter(Boolean)) });
    } catch (err) {
      return fail(c, err);
    }
  });

  /* ---------- 内容标注（地市、发布媒体、体裁、重磅）的人工修改 ---------- */
  app.patch("/api/items/:id/tags", async (c) => {
    try {
      const b = await body(c);
      const patch: TagPatch = {};
      if ("region" in b) patch.region = b.region as TagPatch["region"];
      if ("media" in b) patch.media = b.media as TagPatch["media"];
      if ("genre" in b) patch.genre = b.genre as TagPatch["genre"];
      if ("heavy" in b) patch.heavy = b.heavy === null ? null : Boolean(b.heavy);
      patchItemTags(idParam(c), patch);
      return c.json({ ok: true });
    } catch (err) {
      return fail(c, err);
    }
  });

  /* ---------- 报告 ---------- */
  /** 列表：?kind=&status=generating|ready|failed&q=标题或期号&from=&to=（统计区间和这段日期有交集）&page=&pageSize= */
  app.get("/api/reports", (c) => {
    const q = (k: string) => c.req.query(k);
    const k = q("kind");
    const s = q("status");
    return c.json(
      listReports(
        {
          kind: k === "daily" || k === "weekly" || k === "monthly" || k === "special" ? (k as ReportKind) : null,
          status: s === "generating" || s === "ready" || s === "failed" ? s : null,
          q: q("q") ?? null,
          from: q("from") ?? null,
          to: q("to") ?? null,
        },
        Number(q("page") ?? 1),
        Number(q("pageSize") ?? 20),
      ),
    );
  });

  app.post("/api/reports", async (c) => {
    try {
      return c.json(createReport(parseReportRequest(await body(c))));
    } catch (err) {
      return fail(c, err);
    }
  });

  /** 批量删除：{ ids: [1, 2] } */
  app.post("/api/reports/batch-delete", async (c) => {
    try {
      return c.json({ deleted: deleteReports(cleanIds((await body(c)).ids)) });
    } catch (err) {
      return fail(c, err);
    }
  });

  /**
   * 批量下载：?ids=1,2,3&formats=docx,xlsx，打成一个 ZIP（文件名和单份下载一样）。
   * 没生成好的跳过，响应头 x-report-count / x-report-skipped 是打包、跳过的份数。要注册在 /api/reports/:id 前面。
   */
  app.get("/api/reports/export.zip", (c) => {
    try {
      const ids = cleanIds((c.req.query("ids") ?? "").split(","));
      if (!ids.length) throw new Error("请选择要下载的报告");
      if (ids.length > 100) throw new Error("一次最多下载 100 份");
      const raw = (c.req.query("formats") ?? "docx").split(",");
      const formats = (["docx", "xlsx"] as const).filter((f) => raw.includes(f));
      if (!formats.length) throw new Error("formats 只能是 docx、xlsx");
      const { buf, included, skipped } = reportsZip(ids, [...formats]);
      if (!included) return fail(c, "选中的报告都还没生成好（或已删除），没有可下载的文件", 404);
      const name = `西藏文旅舆情报告（${included}份）${beijingDay(new Date())}.zip`;
      return c.body(new Uint8Array(buf), 200, {
        "content-type": "application/zip",
        "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(name)}`,
        "x-report-count": String(included),
        "x-report-skipped": String(skipped),
      });
    } catch (err) {
      return fail(c, err);
    }
  });

  app.get("/api/reports/:id", (c) => {
    const r = getReport(idParam(c));
    return r ? c.json(r) : fail(c, "报告不存在", 404);
  });

  /** 手工修改（ReportPatch）：报告信息、各段文字；表格只能删条、改舆情概要 */
  app.put("/api/reports/:id", async (c) => {
    try {
      const r = updateReport(idParam(c), await body(c));
      return r ? c.json(r) : fail(c, "报告不存在", 404);
    } catch (err) {
      return fail(c, err, err instanceof ReportStateError ? 409 : 400);
    }
  });

  app.delete("/api/reports/:id", (c) => c.json({ ok: deleteReport(idParam(c)) }));

  app.post("/api/reports/:id/regenerate", (c) => {
    try {
      const r = regenerateReport(idParam(c));
      return r ? c.json(r) : fail(c, "报告不存在", 404);
    } catch (err) {
      return fail(c, err, 409);
    }
  });

  app.get("/api/reports/:id/export.docx", (c) => {
    const r = getReport(idParam(c));
    if (!r || r.status !== "ready" || !r.content) return fail(c, "报告不存在或还没生成好", 404);
    return c.body(new Uint8Array(reportDocx(r.content)), 200, {
      "content-type": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(reportFileName(r.content, "docx"))}`,
    });
  });

  app.get("/api/reports/:id/export.xlsx", (c) => {
    const r = getReport(idParam(c));
    if (!r || r.status !== "ready" || !r.content) return fail(c, "报告不存在或还没生成好", 404);
    return xlsxResponse(c, reportXlsx(r.content), reportFileName(r.content, "xlsx"));
  });

  /** 七地市每日正面、负面信息（Excel）：?start=2026-01-01&end=2026-12-09&projectIds=1,2 */
  app.get("/api/tibet/region-daily.xlsx", (c) => {
    const start = c.req.query("start");
    const end = c.req.query("end") ?? beijingDay(new Date());
    if (!isDay(start) || !isDay(end) || start > end) return fail(c, "请选择正确的起止日期");
    if (Date.parse(end) - Date.parse(start) > 400 * 86_400_000) return fail(c, "一次最多导出 400 天");
    const ids = projectIdsParam(c.req.query("projectIds")) ?? getTibetSettings().report.projectIds;
    return xlsxResponse(c, regionDailyXlsx(start, end, ids), `西藏七地市文旅舆情每日正负面（${start}至${end}）.xlsx`);
  });

  /* ---------- 数据导入 ---------- */
  app.post("/api/upload/import-preview", async (c) => {
    try {
      const { buf, name } = await upload(c);
      const parsed = parseImportFile(buf, name);
      const columns = Object.fromEntries(Object.entries(parsed.columns).map(([k, i]) => [k, parsed.header[i as number] ?? ""])) as Partial<Record<ImportField, string>>;
      return c.json({
        columns,
        total: parsed.items.length,
        withoutUrl: parsed.items.filter((x) => !x.url).length,
        withSentiment: parsed.items.filter((x) => x.sentimentScore !== null).length,
        skipped: parsed.skipped,
        samples: parsed.items.slice(0, 8).map(({ raw: _r, content: _c, ...x }) => x),
      });
    } catch (err) {
      return fail(c, err);
    }
  });

  app.post("/api/upload/import", async (c) => {
    try {
      const { buf, name } = await upload(c);
      const projectId = Number(c.req.query("projectId")) || null;
      if (projectId && !getProject(projectId)) throw new Error("项目不存在");
      return c.json(importItems(parseImportFile(buf, name), { projectId, useSentiment: c.req.query("useSentiment") !== "0" }));
    } catch (err) {
      return fail(c, err);
    }
  });

  /* ---------- 补采历史 ---------- */
  app.get("/api/backfills", (c) => c.json(listBackfills()));

  app.post("/api/backfills", async (c) => {
    try {
      const b = await body(c);
      return c.json(createBackfill(String(b.sourceId ?? ""), b.startDay, b.endDay));
    } catch (err) {
      return fail(c, err);
    }
  });

  app.post("/api/backfills/:id/cancel", (c) => c.json({ ok: cancelBackfill(idParam(c)) }));

  app.post("/api/backfills/:id/resume", (c) => {
    try {
      return c.json(resumeBackfill(idParam(c)));
    } catch (err) {
      return fail(c, err);
    }
  });

  app.delete("/api/backfills/:id", (c) => {
    try {
      return c.json({ ok: deleteBackfill(idParam(c)) });
    } catch (err) {
      return fail(c, err);
    }
  });
}
