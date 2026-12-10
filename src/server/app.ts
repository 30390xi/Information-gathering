import { Hono } from "hono";
import { serveStatic } from "@hono/node-server/serve-static";
import { bodyLimit } from "hono/body-limit";
import { compress } from "hono/compress";
import { secureHeaders } from "hono/secure-headers";
import { existsSync, readFileSync } from "node:fs";
import { relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { getDb } from "./db.ts";
import { registerAdminRoutes } from "./routes/admin.ts";
import { registerOpenRoutes } from "./routes/open.ts";
import { registerTibetRoutes } from "./routes/tibet.ts";

const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version: string };
export const VERSION = pkg.version;

export function createApp(opts: { serveWeb?: boolean } = {}): Hono {
  const app = new Hono();
  app.use(
    "*",
    secureHeaders({
      referrerPolicy: "no-referrer",
      contentSecurityPolicy: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: ["'self'", "data:", "https:", "http:"],
        connectSrc: ["'self'"],
        frameAncestors: ["'none'"],
      },
    }),
  );
  // 上传文件（关键词库、导入数据）放宽到 30 MB，其它接口 2 MB
  const uploadLimit = bodyLimit({ maxSize: 30 * 1024 * 1024, onError: (c) => c.json({ error: "文件太大（最大 30 MB）" }, 413) });
  const apiLimit = bodyLimit({ maxSize: 2 * 1024 * 1024, onError: (c) => c.json({ error: "请求体太大" }, 413) });
  app.use("/api/*", (c, next) => (c.req.path.startsWith("/api/upload/") ? uploadLimit(c, next) : apiLimit(c, next)));
  app.use("/open/*", bodyLimit({ maxSize: 5 * 1024 * 1024, onError: (c) => c.json({ error: { code: "too_large", message: "请求体太大" } }, 413) }));
  app.use("*", compress());

  app.get("/health", (c) => {
    const row = getDb().prepare("SELECT 1 AS ok").get() as { ok: number } | undefined;
    return c.json({ ok: row?.ok === 1, version: VERSION, time: new Date().toISOString() });
  });

  registerAdminRoutes(app);
  registerTibetRoutes(app);
  registerOpenRoutes(app);
  app.all("/api/*", (c) => c.json({ error: "接口不存在" }, 404));
  app.all("/open/*", (c) => c.json({ error: { code: "not_found", message: "接口不存在" } }, 404));

  if (opts.serveWeb !== false) {
    // serveStatic 的 root 相对 process.cwd()；带 hash 的资源长缓存，index.html 不缓存
    const webDistAbs = fileURLToPath(new URL("../../dist/web", import.meta.url));
    if (existsSync(webDistAbs)) {
      const root = relative(process.cwd(), webDistAbs).split(sep).join("/") || ".";
      app.use("/assets/*", serveStatic({ root, onFound: (_p, c) => c.header("Cache-Control", "public, max-age=31536000, immutable") }));
      app.use(
        "/*",
        serveStatic({
          root,
          onFound: (p, c) => {
            if (p.endsWith(".html")) c.header("Cache-Control", "no-store");
          },
        }),
      );
      app.get("*", serveStatic({ path: root + "/index.html", onFound: (_p, c) => c.header("Cache-Control", "no-store") }));
    } else {
      app.get("/", (c) => c.text("舆情监测服务已启动。前端还没构建：运行 pnpm build，或用 pnpm dev:web 开发。"));
    }
  }
  return app;
}
