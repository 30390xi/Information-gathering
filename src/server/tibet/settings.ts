/**
 * 西藏文旅专项的设置：口径规则（互动量、舆情等级、重磅稿件）、报头与专报默认项、官方媒体库、自定义地市词、关键词库。
 * 存在 settings 表里；地市词、媒体库、关键词库变了以后标注规则的版本号加一，后台把已有内容重新标注一遍。
 */
import { getDb, getSetting, setSetting } from "../db.ts";
import { DEFAULT_MEDIA } from "./media.ts";
import { DEFAULT_RULES } from "./metrics.ts";
import {
  REGIONS,
  douyinSecUidOf,
  isMediaLevel,
  isPlatform,
  kuaishouEidOf,
  weiboUidOf,
  type KeywordLibrary,
  type MediaAccount,
  type MediaEntry,
  type Region,
  type ReportKind,
  type TibetReportSettings,
  type TibetRules,
  type TibetSettings,
} from "../../shared/types.ts";

export const DEFAULT_REPORT: TibetReportSettings = {
  org: "西藏自治区文化和旅游厅",
  dept: "文化融合发展处",
  recipients: "厅领导；区文物局、厅直属各单位、厅机关各处室。",
  issueNext: { daily: 1, weekly: 1, monthly: 1, special: 1 },
  topicName: "冬游西藏",
  topicWords: ["冬游西藏"],
  projectIds: null,
  schedule: { daily: false, weekly: false, monthly: false, hour: 8, weekday: 1 },
};

const emptyRegionTerms = (): Record<Region, string[]> => Object.fromEntries(REGIONS.map((r) => [r, []])) as unknown as Record<Region, string[]>;

/** 每个数据库连接一份缓存（测试里会换内存库） */
const cache = new WeakMap<object, { settings?: TibetSettings; library?: KeywordLibrary; version?: number }>();
function slot() {
  const db = getDb();
  let s = cache.get(db);
  if (!s) {
    s = {};
    cache.set(db, s);
  }
  return s;
}

const num = (v: unknown, fallback: number, min = 0, max = 1e12) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(Math.max(Math.round(n), min), max) : fallback;
};
const str = (v: unknown, fallback: string, max = 200) => (typeof v === "string" ? v.trim().slice(0, max) : fallback);
const words = (v: unknown, max = 500, maxLen = 60): string[] => {
  const arr = Array.isArray(v) ? v : typeof v === "string" ? v.split(/[\n,，、；;]/) : [];
  const out: string[] = [];
  for (const raw of arr) {
    const w = String(raw ?? "").replace(/\s+/g, " ").trim().slice(0, maxLen);
    if (w && !out.includes(w)) out.push(w);
    if (out.length >= max) break;
  }
  return out;
};

function cleanRules(raw: unknown, prev: TibetRules = DEFAULT_RULES): TibetRules {
  const o = (raw && typeof raw === "object" ? raw : {}) as Record<string, any>;
  const lv = (o.levels ?? {}) as Record<string, any>;
  const th = (v: any, p: { reads: number; shares: number; comments: number }) => ({
    reads: num(v?.reads, p.reads),
    shares: num(v?.shares, p.shares),
    comments: num(v?.comments, p.comments),
  });
  const hv = (o.heavy ?? {}) as Record<string, any>;
  return {
    interactionsIncludeLikes: typeof o.interactionsIncludeLikes === "boolean" ? o.interactionsIncludeLikes : prev.interactionsIncludeLikes,
    levels: {
      l1: th(lv.l1, prev.levels.l1),
      l2: th(lv.l2, prev.levels.l2),
      routinePlatforms: Array.isArray(lv.routinePlatforms) ? lv.routinePlatforms.filter(isPlatform) : prev.levels.routinePlatforms,
    },
    heavy: {
      frontPage: typeof hv.frontPage === "boolean" ? hv.frontPage : prev.heavy.frontPage,
      reads: num(hv.reads, prev.heavy.reads),
      interactions: num(hv.interactions, prev.heavy.interactions),
      shares: num(hv.shares, prev.heavy.shares),
      reprints: num(hv.reprints, prev.heavy.reprints),
    },
  };
}

function cleanReport(raw: unknown, prev: TibetReportSettings = DEFAULT_REPORT): TibetReportSettings {
  const o = (raw && typeof raw === "object" ? raw : {}) as Record<string, any>;
  const issue = (o.issueNext ?? {}) as Record<string, unknown>;
  const kinds: ReportKind[] = ["daily", "weekly", "monthly", "special"];
  const ids = o.projectIds === null ? null : Array.isArray(o.projectIds) ? o.projectIds.map(Number).filter((n: number) => Number.isInteger(n) && n > 0) : prev.projectIds;
  return {
    org: str(o.org, prev.org, 60) || DEFAULT_REPORT.org,
    dept: str(o.dept, prev.dept, 60),
    recipients: str(o.recipients, prev.recipients, 300),
    issueNext: Object.fromEntries(kinds.map((k) => [k, num(issue[k], prev.issueNext[k], 1, 1_000_000)])) as Record<ReportKind, number>,
    topicName: str(o.topicName, prev.topicName, 30),
    topicWords: o.topicWords === undefined ? prev.topicWords : words(o.topicWords, 50, 40),
    projectIds: ids && ids.length ? ids : null,
    schedule: (() => {
      const sc = (o.schedule ?? {}) as Record<string, unknown>;
      const p = prev.schedule;
      return {
        daily: typeof sc.daily === "boolean" ? sc.daily : p.daily,
        weekly: typeof sc.weekly === "boolean" ? sc.weekly : p.weekly,
        monthly: typeof sc.monthly === "boolean" ? sc.monthly : p.monthly,
        hour: num(sc.hour, p.hour, 0, 23),
        weekday: num(sc.weekday, p.weekday, 1, 7),
      };
    })(),
  };
}

export function cleanMediaList(raw: unknown): MediaEntry[] {
  if (!Array.isArray(raw)) throw new Error("媒体库格式不对");
  const out: MediaEntry[] = [];
  for (const v of raw) {
    if (!v || typeof v !== "object") continue;
    const o = v as Record<string, unknown>;
    const name = str(o.name, "", 30);
    if (!name || out.some((m) => m.name === name)) continue;
    // 同一平台的同名账号只留一个（后面那个填了 uid、前面的没填时补上）；uid 也可以填主页链接
    const accounts: MediaAccount[] = [];
    for (const a of Array.isArray(o.accounts) ? o.accounts : []) {
      if (!a || typeof a !== "object") continue;
      const x = a as Record<string, unknown>;
      const n = str(x.name, "", 40);
      if (!n || !isPlatform(x.platform)) continue;
      const rawUid = typeof x.uid === "number" ? String(x.uid) : str(x.uid, "", 240);
      const uid =
        x.platform === "weibo"
          ? weiboUidOf(rawUid)
          : x.platform === "douyin"
            ? douyinSecUidOf(rawUid)
            : x.platform === "kuaishou"
              ? kuaishouEidOf(rawUid)
              : "";
      const same = accounts.find((y) => y.platform === x.platform && y.name === n);
      if (same) {
        if (uid && !same.uid) same.uid = uid;
        continue;
      }
      accounts.push({ platform: x.platform, name: n, ...(uid ? { uid } : {}) });
    }
    out.push({
      name,
      level: isMediaLevel(o.level) ? o.level : "other",
      aliases: words(o.aliases, 80, 40),
      domains: words(o.domains, 30, 80).map((d) => d.toLowerCase().replace(/^https?:\/\//, "").replace(/[/?#].*$/, "").replace(/^www\./, "")).filter((d) => /^[a-z0-9.-]+\.[a-z]{2,}$/.test(d)),
      accounts: accounts.slice(0, 50),
      enabled: o.enabled !== false,
    });
    if (out.length >= 200) break;
  }
  return out;
}

function cleanRegionTerms(raw: unknown): Record<Region, string[]> {
  const out = emptyRegionTerms();
  if (raw && typeof raw === "object") for (const r of REGIONS) out[r] = words((raw as Record<string, unknown>)[r], 500, 30);
  return out;
}

export function getTibetSettings(): TibetSettings {
  const s = slot();
  if (s.settings) return s.settings;
  const raw = getSetting<Record<string, unknown>>("tibet", {});
  let media: MediaEntry[];
  try {
    media = raw.media ? cleanMediaList(raw.media) : DEFAULT_MEDIA;
  } catch {
    media = DEFAULT_MEDIA;
  }
  // 老库升级：若尚未预填过默认官媒抖音 sec_uid，给已有同名媒体补上默认抖音账号（不覆盖任何已有配置）
  if (raw.media && !getSetting<boolean>("seeded_douyin_media_uids", false)) {
    const hasAnyDouyinUid = media.some((m) => m.accounts.some((a) => a.platform === "douyin" && a.uid));
    if (!hasAnyDouyinUid) {
      const defMap = new Map(DEFAULT_MEDIA.map((d) => [d.name, d.accounts.filter((a) => a.platform === "douyin" && a.uid)]));
      let changed = false;
      for (const m of media) {
        const defaults = defMap.get(m.name);
        if (!defaults?.length) continue;
        for (const da of defaults) {
          const same = m.accounts.find((x) => x.platform === "douyin" && x.name === da.name);
          if (same) {
            if (!same.uid) {
              same.uid = da.uid;
              changed = true;
            }
          } else {
            m.accounts.push({ ...da });
            changed = true;
          }
        }
      }
      if (changed) setSetting("tibet", { ...raw, media });
    }
    setSetting("seeded_douyin_media_uids", true);
  }
  // 老库升级：若尚未预填过默认官媒快手 eid，给已有同名媒体补上默认快手账号（不覆盖任何已有配置）
  if (raw.media && !getSetting<boolean>("seeded_kuaishou_media_uids", false)) {
    const hasAnyKsUid = media.some((m) => m.accounts.some((a) => a.platform === "kuaishou" && a.uid));
    if (!hasAnyKsUid) {
      const defMap = new Map(DEFAULT_MEDIA.map((d) => [d.name, d.accounts.filter((a) => a.platform === "kuaishou" && a.uid)]));
      let changed = false;
      for (const m of media) {
        const defaults = defMap.get(m.name);
        if (!defaults?.length) continue;
        for (const da of defaults) {
          const same = m.accounts.find((x) => x.platform === "kuaishou" && x.name === da.name);
          if (same) {
            if (!same.uid) {
              same.uid = da.uid;
              changed = true;
            }
          } else {
            m.accounts.push({ ...da });
            changed = true;
          }
        }
      }
      if (changed) setSetting("tibet", { ...raw, media });
    }
    setSetting("seeded_kuaishou_media_uids", true);
  }
  s.settings = { rules: cleanRules(raw.rules), report: cleanReport(raw.report), media, regionTerms: cleanRegionTerms(raw.regionTerms) };
  return s.settings;
}

export type TibetSettingsPatch = { rules?: unknown; report?: unknown; media?: unknown; regionTerms?: unknown };

export function updateTibetSettings(patch: TibetSettingsPatch): TibetSettings {
  const prev = getTibetSettings();
  const next: TibetSettings = {
    rules: patch.rules === undefined ? prev.rules : cleanRules(patch.rules, prev.rules),
    report: patch.report === undefined ? prev.report : cleanReport(patch.report, prev.report),
    media: patch.media === undefined ? prev.media : cleanMediaList(patch.media),
    regionTerms: patch.regionTerms === undefined ? prev.regionTerms : cleanRegionTerms(patch.regionTerms),
  };
  setSetting("tibet", next);
  slot().settings = next;
  if (JSON.stringify([prev.media, prev.regionTerms]) !== JSON.stringify([next.media, next.regionTerms])) bumpTagsVersion();
  return next;
}

const MEDIA_NAME_RE = /(?:日报|晚报|晨报|商报|都市报|青年报|时报|早报|新闻|新闻社|新闻网|卫视|广播|电视台|广电|融媒|融媒体中心|文旅|文旅厅|文旅局|发布|中工网|人民网|新华网|央视网|光明网|央广网|中国网|环球网|澎湃|观察者网)$/;

/** 判断一个账号名是否像正规媒体/政务号（避免把普通个人博主自动加进官方媒体库） */
export function isLikelyMediaAccount(name: string, verified = false): boolean {
  const n = name.trim();
  if (!n || n.length < 2 || n.length > 20) return false;
  if (MEDIA_NAME_RE.test(n)) return true;
  if (verified && /(?:报社|报|媒体|传媒|电视台|广播|新闻|文旅|政务|官方)/.test(n)) return true;
  return false;
}

/**
 * 动态发现并补充官方媒体库（用于快手/抖音全局搜索时顺带收录新媒体源）：
 * - 已存在的媒体若缺少该平台的 uid/eid，自动补齐；
 * - 未登记但符合正规媒体特征的新账号，自动以 level="other" 新增到官方媒体库（受 200 上限保护）。
 */
export function autoRegisterDiscoveredMedia(
  candidates: { platform: "kuaishou" | "douyin"; name: string; uid?: string | null; verified?: boolean }[],
): { added: string[]; enriched: string[] } {
  if (!candidates.length) return { added: [], enriched: [] };
  const prev = getTibetSettings();
  const list: MediaEntry[] = prev.media.map((m) => ({
    ...m,
    aliases: [...m.aliases],
    domains: [...m.domains],
    accounts: m.accounts.map((a) => ({ ...a })),
  }));
  const added: string[] = [];
  const enriched: string[] = [];
  let changed = false;

  for (const c of candidates) {
    const name = str(c.name, "", 30);
    if (!name) continue;
    const uid = c.platform === "kuaishou" ? kuaishouEidOf(c.uid ?? "") : douyinSecUidOf(c.uid ?? "");
    // 查找是否已有同名媒体或别名/账号名
    const existing = list.find(
      (m) => m.name === name || m.aliases.includes(name) || m.accounts.some((a) => a.name === name || (uid && a.platform === c.platform && a.uid === uid)),
    );
    if (existing) {
      if (uid) {
        const sameAcc = existing.accounts.find((a) => a.platform === c.platform && (a.name === name || a.uid === uid));
        if (sameAcc) {
          if (!sameAcc.uid) {
            sameAcc.uid = uid;
            changed = true;
            enriched.push(`${existing.name}(${name})`);
          }
        } else if (existing.accounts.length < 50) {
          existing.accounts.push({ platform: c.platform, name, uid });
          changed = true;
          enriched.push(`${existing.name}(${name})`);
        }
      }
      continue;
    }
    if (list.length >= 200) continue;
    if (!isLikelyMediaAccount(name, Boolean(c.verified))) continue;
    list.push({
      name,
      level: "other",
      aliases: [name],
      domains: [],
      accounts: uid ? [{ platform: c.platform, name, uid }] : [{ platform: c.platform, name }],
      enabled: true,
    });
    added.push(name);
    changed = true;
  }

  if (changed) updateTibetSettings({ media: list });
  return { added, enriched };
}

/** 生成一期报告后期号加一 */
export function takeIssueNo(kind: ReportKind, override?: number | null): number {
  const s = getTibetSettings();
  const no = override && override > 0 ? Math.round(override) : s.report.issueNext[kind];
  updateTibetSettings({ report: { ...s.report, issueNext: { ...s.report.issueNext, [kind]: no + 1 } } });
  return no;
}

/* ---------- 关键词库 ---------- */

const EMPTY_LIBRARY: KeywordLibrary = { name: "", importedAt: null, updatedAt: null, categories: [] };

export function getKeywordLibrary(): KeywordLibrary {
  const s = slot();
  if (!s.library) s.library = getSetting<KeywordLibrary>("keyword_library", EMPTY_LIBRARY);
  return s.library;
}

export function saveKeywordLibrary(lib: KeywordLibrary): KeywordLibrary {
  const next = { ...lib, updatedAt: new Date().toISOString() };
  setSetting("keyword_library", next);
  slot().library = next;
  bumpTagsVersion();
  return next;
}

/* ---------- 标注规则版本 ---------- */

export function tagsVersion(): number {
  const s = slot();
  if (s.version === undefined) s.version = getSetting<number>("tibet_tags_version", 1);
  return s.version;
}

export function bumpTagsVersion(): number {
  const v = tagsVersion() + 1;
  setSetting("tibet_tags_version", v);
  slot().version = v;
  return v;
}
