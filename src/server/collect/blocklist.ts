/**
 * 作者 / 域名黑名单：固定几个营销号、旅行社广告号、垃圾站反复入库时，比排除词拦得干净。
 *
 *   作者：和内容的作者、来源名称（账号名）比较。繁简、全半角、大小写互通，开头的 @ 忽略；
 *         整个名字一样才算，可以用 * 代表任意几个字（「*旅行社」拦所有以「旅行社」结尾的账号）。
 *   域名：「example.com」拦这个网站和它的全部子域名；也可以带路径，只拦某个栏目或账号主页下的内容
 *         （「weibo.com/1234567」）。粘贴完整网址会自动取出域名和路径。
 *
 * 全局黑名单（系统设置）：命中的内容直接丢弃，不入库、不匹配任何项目、不送 AI。
 * 项目黑名单（项目设置）：内容照常入库（可能和别的项目有关），只是不收进这个项目。
 */
import { all, getSetting, nowIso, run, setSetting, tx } from "../db.ts";
import { normText } from "../lib/text.ts";
import { cleanWordList } from "./matcher.ts";
import type { BlockedMatches, Blocklist } from "../../shared/types.ts";

export const BLOCKLIST_LIMITS = { entries: 500, authorLength: 60, domainLength: 200 } as const;

type AuthorRule = { raw: string; exact: string | null; re: RegExp | null };
type DomainRule = { raw: string; host: string; path: string };
export type CompiledBlocklist = { authors: AuthorRule[]; domains: DomainRule[] };

const EMPTY: CompiledBlocklist = { authors: [], domains: [] };

/** 账号名的比较口径：和关键词一样的归一化，再去掉开头的 @ */
function normName(value: string): string {
  return normText(value).replace(/^@+/, "").trim();
}

function compileAuthor(raw: string): AuthorRule | null {
  const n = normName(raw);
  if (!n || /^\*+$/.test(n)) return null;
  if (!n.includes("*")) return { raw, exact: n, re: null };
  const pattern = n
    .split("*")
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*");
  return { raw, exact: null, re: new RegExp(`^${pattern}$`, "u") };
}

/** 「https://www.Example.com/abc/?x=1」→「example.com/abc」；不像域名时返回 null */
export function normalizeDomainEntry(raw: string): string | null {
  let s = String(raw ?? "").trim().toLowerCase();
  if (!s) return null;
  s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//, "").replace(/^\*\./, "");
  try {
    const u = new URL(`http://${s}`);
    const host = u.hostname.replace(/^www\./, "");
    if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host)) return null;
    const path = u.pathname.replace(/\/+$/, "");
    return path ? host + path : host;
  } catch {
    return null;
  }
}

function compileDomain(raw: string): DomainRule | null {
  const n = normalizeDomainEntry(raw);
  if (!n) return null;
  const slash = n.indexOf("/");
  return slash < 0 ? { raw, host: n, path: "" } : { raw, host: n.slice(0, slash), path: n.slice(slash) };
}

export function compileBlocklist(list: Blocklist | null | undefined): CompiledBlocklist {
  if (!list || (!list.authors.length && !list.domains.length)) return EMPTY;
  return {
    authors: list.authors.map(compileAuthor).filter((r): r is AuthorRule => Boolean(r)),
    domains: list.domains.map(compileDomain).filter((r): r is DomainRule => Boolean(r)),
  };
}

export function isEmptyBlocklist(c: CompiledBlocklist): boolean {
  return !c.authors.length && !c.domains.length;
}

function urlParts(url: string): { host: string; path: string } | null {
  try {
    const u = new URL(url);
    return { host: u.hostname.toLowerCase().replace(/^www\./, ""), path: u.pathname.toLowerCase().replace(/\/+$/, "") };
  } catch {
    return null;
  }
}

/** 内容命中黑名单时返回命中的那一项（用户写的原样），否则 null */
export function blockedBy(c: CompiledBlocklist, item: { author?: string | null; siteName?: string | null; url: string }): string | null {
  if (c.authors.length) {
    const names = [item.author, item.siteName].filter((s): s is string => Boolean(s && s.trim())).map(normName);
    for (const r of c.authors) {
      for (const n of names) if (r.exact !== null ? n === r.exact : r.re!.test(n)) return r.raw;
    }
  }
  if (c.domains.length) {
    const u = urlParts(item.url);
    if (u) {
      for (const r of c.domains) {
        const hostOk = u.host === r.host || u.host.endsWith(`.${r.host}`);
        if (hostOk && (!r.path || u.path === r.path || u.path.startsWith(`${r.path}/`))) return r.raw;
      }
    }
  }
  return null;
}

/** 校验并整理用户填的黑名单：去重、限长；域名统一成「example.com/路径」的写法 */
export function cleanBlocklist(input: { authors?: unknown; domains?: unknown }): Blocklist {
  const authors = cleanWordList(input.authors ?? [], "屏蔽的作者", BLOCKLIST_LIMITS.entries, BLOCKLIST_LIMITS.authorLength);
  for (const a of authors) if (!compileAuthor(a)) throw new Error(`屏蔽的作者「${a}」无效：不能只写 *`);
  const domains: string[] = [];
  for (const d of cleanWordList(input.domains ?? [], "屏蔽的域名", BLOCKLIST_LIMITS.entries, BLOCKLIST_LIMITS.domainLength)) {
    const n = normalizeDomainEntry(d);
    if (!n) throw new Error(`「${d.slice(0, 40)}」不是有效的域名，例如 example.com 或 example.com/abc`);
    if (!domains.includes(n)) domains.push(n);
  }
  return { authors, domains };
}

/* ------------------------------------------------------------------ *
 * 全局黑名单（存在系统设置里）
 * ------------------------------------------------------------------ */

export function getGlobalBlocklist(): Blocklist {
  const raw = getSetting<Partial<Blocklist>>("blocklist", {});
  return {
    authors: Array.isArray(raw.authors) ? raw.authors.map(String) : [],
    domains: Array.isArray(raw.domains) ? raw.domains.map(String) : [],
  };
}

export function setGlobalBlocklist(input: { authors?: unknown; domains?: unknown }): Blocklist {
  const list = cleanBlocklist(input);
  setSetting("blocklist", list);
  return list;
}

/** 往黑名单里加一项（详情里「屏蔽这个作者 / 网站」）；已经有了就不重复加 */
export function addToBlocklist(list: Blocklist, entry: { author?: string | null; domain?: string | null }): Blocklist {
  return cleanBlocklist({
    authors: entry.author ? [...list.authors, entry.author] : list.authors,
    domains: entry.domain ? [...list.domains, entry.domain] : list.domains,
  });
}

/* ------------------------------------------------------------------ *
 * 已经收录的：找出来、移到回收站
 * ------------------------------------------------------------------ */

type Row = { id: number; author: string | null; site_name: string | null; url: string };

function blockedMentionIds(list: Blocklist, projectId: number | null): { ids: number[]; by: Map<number, string> } {
  const c = compileBlocklist(list);
  const ids: number[] = [];
  const by = new Map<number, string>();
  if (isEmptyBlocklist(c)) return { ids, by };
  const rows = all<Row>(
    `SELECT m.id, i.author, i.site_name, i.url FROM mentions m JOIN items i ON i.id = m.item_id
      WHERE m.deleted_at IS NULL ${projectId ? "AND m.project_id = ?" : ""} ORDER BY m.published_at DESC, m.id DESC`,
    ...(projectId ? [projectId] : []),
  );
  for (const r of rows) {
    const hit = blockedBy(c, { author: r.author, siteName: r.site_name, url: r.url });
    if (!hit) continue;
    ids.push(r.id);
    if (by.size < 8) by.set(r.id, hit);
  }
  return { ids, by };
}

/** 已收录（未删除）的舆情里有多少条来自这些作者 / 网站；projectId 为空时看全部项目 */
export function findBlockedMentions(list: Blocklist, projectId: number | null): BlockedMatches {
  const { ids, by } = blockedMentionIds(list, projectId);
  const sampleIds = [...by.keys()];
  const samples = sampleIds.length
    ? all<{ id: number; title: string; url: string; author: string | null; site_name: string | null; project_name: string }>(
        `SELECT m.id, i.title, i.url, i.author, i.site_name, p.name AS project_name FROM mentions m
           JOIN items i ON i.id = m.item_id JOIN projects p ON p.id = m.project_id
          WHERE m.id IN (${sampleIds.map(() => "?").join(",")})`,
        ...sampleIds,
      )
        .sort((a, b) => sampleIds.indexOf(a.id) - sampleIds.indexOf(b.id))
        .map((r) => ({ id: r.id, title: r.title, url: r.url, projectName: r.project_name, who: r.author || r.site_name, by: by.get(r.id)! }))
    : [];
  return { count: ids.length, samples };
}

/** 把已收录的这些舆情移到回收站（软删除，可以恢复），返回条数 */
export function purgeBlockedMentions(list: Blocklist, projectId: number | null): number {
  const { ids } = blockedMentionIds(list, projectId);
  const now = nowIso();
  let changed = 0;
  tx(() => {
    for (let i = 0; i < ids.length; i += 500) {
      const chunk = ids.slice(i, i + 500);
      changed += run(`UPDATE mentions SET deleted_at = ?, updated_at = ? WHERE id IN (${chunk.map(() => "?").join(",")}) AND deleted_at IS NULL`, now, now, ...chunk).changes;
    }
  });
  return changed;
}
