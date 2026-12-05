/**
 * 鉴权：
 *   - 管理后台：ADMIN_PASSWORD 登录后发签名 Cookie，有效 7 天，期间有访问就自动续期（常驻的展示屏不会每周掉线），
 *     7 天没访问才需要重新登录。没设置密码时后台免登录（仅适合本机/内网试用）。
 *   - 开放接口：Authorization: Bearer <API Key>，按权限（read / ingest）和项目范围校验。
 *     密钥只在创建时显示一次，库里只存 SHA-256 摘要。
 */
import type { Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { getConnInfo } from "@hono/node-server/conninfo";
import { isIP } from "node:net";
import { config } from "./config.ts";
import { all, get, nowIso, parseJson, run } from "./db.ts";
import { randomToken, sha256Hex, signToken, timingSafeEqualStr, verifySignedToken } from "./lib/crypto.ts";
import type { ApiKeyView } from "../shared/types.ts";

const SESSION_COOKIE = "yq_session";
const SESSION_TTL_SEC = 7 * 86_400;

export function authRequired(): boolean {
  return Boolean(config.adminPassword);
}

export function clientIp(c: Context): string {
  if (config.trustProxy) {
    const forwarded = c.req.header("x-forwarded-for")?.split(",")[0]?.trim();
    if (forwarded && isIP(forwarded)) return forwarded;
  }
  try {
    return getConnInfo(c).remote.address ?? "unknown";
  } catch {
    return "unknown";
  }
}

function isHttps(c: Context): boolean {
  if (new URL(c.req.url).protocol === "https:") return true;
  return config.trustProxy && c.req.header("x-forwarded-proto") === "https";
}

export function isLoggedIn(c: Context): boolean {
  if (!authRequired()) return true;
  const token = getCookie(c, SESSION_COOKIE);
  return Boolean(token && verifySignedToken<{ sub: string }>(token)?.sub === "admin");
}

export function checkPassword(password: string): boolean {
  return authRequired() && timingSafeEqualStr(password, config.adminPassword);
}

export function startSession(c: Context): void {
  setCookie(c, SESSION_COOKIE, signToken({ sub: "admin" }, SESSION_TTL_SEC), {
    httpOnly: true,
    sameSite: "Lax",
    secure: isHttps(c),
    path: "/",
    maxAge: SESSION_TTL_SEC,
  });
}

/** 滑动续期：会话签发超过一天、又有请求时，重新签发一个 7 天的（最多一天续一次） */
export function refreshSession(c: Context): void {
  if (!authRequired()) return;
  const token = getCookie(c, SESSION_COOKIE);
  const body = token ? verifySignedToken<{ sub: string; exp: number }>(token) : null;
  if (body?.sub === "admin" && body.exp - Date.now() < (SESSION_TTL_SEC - 86_400) * 1000) startSession(c);
}

export function endSession(c: Context): void {
  deleteCookie(c, SESSION_COOKIE, { path: "/" });
}

/* ------------------------------------------------------------------ *
 * 简单的滑动窗口限流（登录、开放接口）
 * ------------------------------------------------------------------ */

export class WindowLimiter {
  private entries = new Map<string, { count: number; until: number }>();
  /** 返回需要等待的秒数，0 表示放行 */
  take(key: string, limit: number, windowMs: number, now = Date.now()): number {
    let e = this.entries.get(key);
    if (!e || e.until <= now) {
      if (this.entries.size > 10_000) for (const [k, v] of this.entries) if (v.until <= now) this.entries.delete(k);
      e = { count: 0, until: now + windowMs };
      this.entries.set(key, e);
    }
    if (e.count >= limit) return Math.max(1, Math.ceil((e.until - now) / 1000));
    e.count += 1;
    return 0;
  }
}

export const loginLimiter = new WindowLimiter();
export const apiLimiter = new WindowLimiter();

/* ------------------------------------------------------------------ *
 * 开放接口密钥
 * ------------------------------------------------------------------ */

export type ApiScope = "read" | "ingest";

type DbKey = {
  id: number;
  name: string;
  prefix: string;
  key_hash: string;
  scopes: string;
  project_ids: string | null;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
};

function toView(r: DbKey): ApiKeyView {
  return {
    id: r.id,
    name: r.name,
    prefix: r.prefix,
    scopes: parseJson<ApiScope[]>(r.scopes, ["read"]),
    projectIds: r.project_ids ? parseJson<number[]>(r.project_ids, []) : null,
    createdAt: r.created_at,
    lastUsedAt: r.last_used_at,
    revokedAt: r.revoked_at,
  };
}

export function listApiKeys(): ApiKeyView[] {
  return all<DbKey>("SELECT * FROM api_keys ORDER BY revoked_at IS NOT NULL, id DESC").map(toView);
}

export function createApiKey(input: { name: string; scopes: ApiScope[]; projectIds: number[] | null }): { key: string; view: ApiKeyView } {
  const name = input.name.trim().slice(0, 40);
  if (!name) throw new Error("请填写密钥名称，例如「智慧景区平台」");
  const scopes = [...new Set(input.scopes.filter((s) => s === "read" || s === "ingest"))];
  if (!scopes.length) throw new Error("至少选择一种权限");
  const key = `yq_${randomToken(24)}`;
  const r = run(
    "INSERT INTO api_keys (name, prefix, key_hash, scopes, project_ids, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    name, key.slice(0, 10), sha256Hex(key), JSON.stringify(scopes), input.projectIds?.length ? JSON.stringify(input.projectIds) : null, nowIso(),
  );
  return { key, view: toView(get<DbKey>("SELECT * FROM api_keys WHERE id = ?", r.lastInsertRowid)!) };
}

export function revokeApiKey(id: number): void {
  run("UPDATE api_keys SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ?", nowIso(), id);
}

export function deleteApiKey(id: number): void {
  run("DELETE FROM api_keys WHERE id = ?", id);
}

export type ApiPrincipal = { id: number; name: string; scopes: ApiScope[]; projectIds: number[] | null };

export function authenticateApiKey(c: Context): ApiPrincipal | null {
  const auth = c.req.header("authorization") ?? "";
  const key = auth.startsWith("Bearer ") ? auth.slice(7).trim() : (c.req.header("x-api-key") ?? "").trim();
  if (!key.startsWith("yq_")) return null;
  const row = get<DbKey>("SELECT * FROM api_keys WHERE key_hash = ? AND revoked_at IS NULL", sha256Hex(key));
  if (!row) return null;
  // last_used_at 精确到分钟就够了，避免每个请求都写库
  const now = nowIso();
  if (!row.last_used_at || row.last_used_at.slice(0, 16) !== now.slice(0, 16)) run("UPDATE api_keys SET last_used_at = ? WHERE id = ?", now, row.id);
  const v = toView(row);
  return { id: v.id, name: v.name, scopes: v.scopes, projectIds: v.projectIds };
}

export function principalCanSee(p: ApiPrincipal, projectId: number): boolean {
  return !p.projectIds || p.projectIds.includes(projectId);
}
