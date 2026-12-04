/**
 * 极简 hash 路由：#/、#/p/3、#/p/3/edit、#/new、#/sources、#/sources/new、#/sources/:id、#/runs、#/api、#/settings。
 * hash 里的查询串（#/p/3?label=negative）用于可分享的筛选条件。
 */
import { useEffect, useState } from "react";

export type Route =
  | { name: "overview" }
  | { name: "project"; id: number }
  | { name: "projectEdit"; id: number }
  | { name: "projectNew" }
  | { name: "sources" }
  | { name: "sourceNew" }
  | { name: "sourceEdit"; id: string }
  | { name: "runs" }
  | { name: "api" }
  | { name: "settings" };

export function parseHash(hash: string): { route: Route; query: URLSearchParams } {
  const raw = hash.replace(/^#/, "") || "/";
  const [path = "/", search = ""] = raw.split("?");
  const query = new URLSearchParams(search);
  const parts = path.split("/").filter(Boolean);
  const route: Route = (() => {
    if (!parts.length) return { name: "overview" };
    if (parts[0] === "p" && parts[1] && /^\d+$/.test(parts[1])) {
      return parts[2] === "edit" ? { name: "projectEdit", id: Number(parts[1]) } : { name: "project", id: Number(parts[1]) };
    }
    if (parts[0] === "new") return { name: "projectNew" };
    if (parts[0] === "sources") {
      if (parts[1] === "new") return { name: "sourceNew" };
      if (parts[1]) return { name: "sourceEdit", id: decodeURIComponent(parts[1]) };
      return { name: "sources" };
    }
    if (parts[0] === "runs") return { name: "runs" };
    if (parts[0] === "api") return { name: "api" };
    if (parts[0] === "settings") return { name: "settings" };
    return { name: "overview" };
  })();
  return { route, query };
}

export function useHashRoute(): { route: Route; query: URLSearchParams } {
  const [state, setState] = useState(() => parseHash(window.location.hash));
  useEffect(() => {
    const on = () => setState(parseHash(window.location.hash));
    window.addEventListener("hashchange", on);
    return () => window.removeEventListener("hashchange", on);
  }, []);
  return state;
}

export function navigate(path: string): void {
  window.location.hash = path.startsWith("#") ? path : `#${path}`;
}

/** 只改 hash 里的查询串，不产生新的历史记录 */
export function replaceQuery(params: Record<string, string | number | null | undefined>): void {
  const raw = window.location.hash.replace(/^#/, "") || "/";
  const [path = "/"] = raw.split("?");
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== "") q.set(k, String(v));
  const s = q.toString();
  history.replaceState(null, "", `#${path}${s ? `?${s}` : ""}`);
}
