import { serve } from "@hono/node-server";
import { config, isProduction } from "./config.ts";
import { dbPath, migrate } from "./db.ts";
import { createApp, VERSION } from "./app.ts";
import { seedSources } from "./collect/sources.ts";
import { recoverState, startScheduler, wireManualHooks } from "./collect/scheduler.ts";
import { authRequired } from "./auth.ts";

migrate();
seedSources();
recoverState();

const app = createApp();

if (config.enableScheduler) startScheduler();
else wireManualHooks();

serve({ fetch: app.fetch, port: config.port, hostname: config.host }, (info) => {
  console.log(`[yuqing] v${VERSION} 已启动：http://${info.address === "0.0.0.0" ? "127.0.0.1" : info.address}:${info.port}`);
  console.log(`[yuqing] 数据库：${dbPath()}；调度器：${config.enableScheduler ? "开启" : "关闭"}`);
  if (!authRequired()) {
    console.warn(
      isProduction
        ? "[yuqing] ⚠ 没有设置 ADMIN_PASSWORD：任何能访问这个地址的人都能进入管理后台。请在 .env 里设置后重启。"
        : "[yuqing] 提示：没有设置 ADMIN_PASSWORD，管理后台免登录（仅适合本机试用）。",
    );
  }
});

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    console.log(`[yuqing] 收到 ${sig}，退出`);
    process.exit(0);
  });
}
