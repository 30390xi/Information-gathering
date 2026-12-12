import { existsSync } from "node:fs";
import { resolve } from "node:path";

// 只加载一次；容器里通常直接用真实环境变量。测试时设 YQ_SKIP_ENV_FILE=1 跳过。
if (process.env.YQ_SKIP_ENV_FILE !== "1") {
  for (const file of [".env.local", ".env"]) {
    const p = resolve(process.cwd(), file);
    if (existsSync(p)) {
      try {
        process.loadEnvFile(p);
      } catch {
        /* 忽略损坏的 env 文件 */
      }
    }
  }
}

// 网页上「昨天 12:30」「2026-12-03 14:47」这类没有时区的写法一律按北京时间理解，
// 与服务器所在时区无关（Node 允许运行时设置 TZ）。
if (!process.env.TZ) process.env.TZ = "Asia/Shanghai";

const str = (key: string, fallback = "") => (process.env[key] ?? fallback).trim();
const num = (key: string, fallback: number) => {
  const raw = Number(str(key));
  return Number.isFinite(raw) && raw > 0 ? raw : fallback;
};
const bool = (key: string, fallback: boolean) => {
  const raw = str(key).toLowerCase();
  if (!raw) return fallback;
  return raw === "1" || raw === "true" || raw === "yes" || raw === "on";
};

export const config = {
  port: num("PORT", 8788),
  host: str("HOST", "127.0.0.1"),
  databasePath: str("DATABASE_PATH", "./data/yuqing.db"),
  nodeEnv: str("NODE_ENV", "development"),

  /** 管理后台登录密码；不设置时后台不需要登录（仅适合本机或内网试用） */
  adminPassword: str("ADMIN_PASSWORD"),
  /** 会话签名与密钥加密用；不设置时自动生成并存进数据库 */
  sessionSecret: str("SESSION_SECRET"),
  /** 在反向代理后面时开启，才会信任 X-Forwarded-For / X-Forwarded-Proto */
  trustProxy: bool("TRUST_PROXY", false),

  httpProxy: str("HTTP_PROXY"),
  httpsProxy: str("HTTPS_PROXY"),
  fetchTimeoutMs: num("FETCH_TIMEOUT_MS", 20_000),
  /** 同时进行的采集请求数（同一站点始终串行） */
  collectConcurrency: num("COLLECT_CONCURRENCY", 3),
  /** 自定义信息源能否访问内网地址（内部系统默认允许，便于接内网接口） */
  allowPrivateUrls: bool("ALLOW_PRIVATE_URLS", true),
  enableScheduler: bool("ENABLE_SCHEDULER", true),

  /**
   * 本机采集器安装包：缓存目录（Node.js 运行环境、打好的安装包；默认在数据库旁边的 collector 目录），
   * 下载 Node.js 的镜像站（默认 npmmirror，失败再试 nodejs.org）和版本（默认 22 版的最新版）。
   */
  collectorCacheDir: str("COLLECTOR_CACHE_DIR"),
  collectorNodeMirror: str("COLLECTOR_NODE_MIRROR"),
  collectorNodeVersion: str("COLLECTOR_NODE_VERSION"),

  /** 首次启动时写入 AI 设置的默认值（之后以网页里的设置为准） */
  aiBaseUrl: str("AI_BASE_URL"),
  aiApiKey: str("AI_API_KEY"),
  aiModel: str("AI_MODEL"),
};

export const isProduction = config.nodeEnv === "production";
