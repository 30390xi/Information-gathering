/** 测试环境：内存数据库、不读 .env、不开调度器。必须在其它模块之前导入。 */
process.env.YQ_SKIP_ENV_FILE = "1";
process.env.DATABASE_PATH = ":memory:";
process.env.ENABLE_SCHEDULER = "false";
process.env.TZ = "Asia/Shanghai";
delete process.env.ADMIN_PASSWORD;
delete process.env.AI_API_KEY;
delete process.env.HTTPS_PROXY;
delete process.env.HTTP_PROXY;

const { closeDb, migrate } = await import("../src/server/db.ts");
const { resetCryptoCache } = await import("../src/server/lib/crypto.ts");
const { seedSources } = await import("../src/server/collect/sources.ts");
const { resetAiHealth, setAiClockForTest } = await import("../src/server/ai/health.ts");
const { setAiFetchForTest } = await import("../src/server/ai/client.ts");

/** 每个用例开始前调用：换一个全新的内存库，清掉模型的熔断状态和模拟接口 */
export function freshDb(): void {
  closeDb();
  resetCryptoCache();
  resetAiHealth();
  setAiClockForTest(null);
  setAiFetchForTest(null);
  migrate();
  seedSources();
}
