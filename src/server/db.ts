import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { config } from "./config.ts";

export type Param = string | number | bigint | null | Uint8Array;

let db: DatabaseSync | null = null;

/**
 * 舆情的有效情感标签：人工校正优先；判为不相关的单独计；还没分析的算 pending。
 * 存在 mentions.label 列里，由触发器维护（迁移 v6）。不用生成列：SQLite 里只要查询用到生成列，
 * 任何索引都不能直接满足查询（必须回表），30 万条时按项目聚合要慢十几倍。
 */
const labelCase = (row: string) => `CASE
    WHEN COALESCE(${row}manual_relevant, ${row}relevant, 1) = 0 THEN 'irrelevant'
    WHEN COALESCE(${row}manual_sentiment, ${row}sentiment) IS NULL THEN 'pending'
    WHEN COALESCE(${row}manual_sentiment, ${row}sentiment) >= 4 THEN 'positive'
    WHEN COALESCE(${row}manual_sentiment, ${row}sentiment) <= 2 THEN 'negative'
    ELSE 'neutral' END`;

/** 迁移按顺序执行，user_version 记录执行到第几步。只能追加，不能改已发布的步骤。 */
const MIGRATIONS: string[] = [
  /* v1 */ `
  CREATE TABLE IF NOT EXISTS settings (
    key        TEXT PRIMARY KEY,
    value      TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS projects (
    id                  INTEGER PRIMARY KEY AUTOINCREMENT,
    name                TEXT NOT NULL,
    description         TEXT NOT NULL DEFAULT '',
    keywords            TEXT NOT NULL DEFAULT '[]',
    must_words          TEXT NOT NULL DEFAULT '[]',
    exclude_words       TEXT NOT NULL DEFAULT '[]',
    search_queries      TEXT NOT NULL DEFAULT '[]',
    source_ids          TEXT NOT NULL DEFAULT '[]',
    excluded_source_ids TEXT NOT NULL DEFAULT '[]',
    interval_hours      REAL NOT NULL DEFAULT 5,
    ai_enabled          INTEGER NOT NULL DEFAULT 1,
    enabled             INTEGER NOT NULL DEFAULT 1,
    next_run_at         TEXT,
    last_run_at         TEXT,
    last_status         TEXT,
    last_error          TEXT,
    created_at          TEXT NOT NULL,
    updated_at          TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS sources (
    id             TEXT PRIMARY KEY,
    name           TEXT NOT NULL,
    type           TEXT NOT NULL,
    platform       TEXT NOT NULL DEFAULT 'news',
    scope          TEXT NOT NULL DEFAULT 'project',
    config         TEXT NOT NULL DEFAULT '{}',
    builtin        INTEGER NOT NULL DEFAULT 0,
    enabled        INTEGER NOT NULL DEFAULT 1,
    fetch_content  INTEGER NOT NULL DEFAULT 1,
    interval_hours REAL NOT NULL DEFAULT 5,
    next_run_at    TEXT,
    last_run_at    TEXT,
    last_status    TEXT,
    last_error     TEXT,
    last_count     INTEGER NOT NULL DEFAULT 0,
    fail_streak    INTEGER NOT NULL DEFAULT 0,
    created_at     TEXT NOT NULL,
    updated_at     TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS items (
    id               INTEGER PRIMARY KEY AUTOINCREMENT,
    url              TEXT NOT NULL,
    url_key          TEXT NOT NULL UNIQUE,
    title            TEXT NOT NULL,
    summary          TEXT NOT NULL DEFAULT '',
    content          TEXT NOT NULL DEFAULT '',
    content_status   TEXT NOT NULL DEFAULT 'none',
    content_attempts INTEGER NOT NULL DEFAULT 0,
    author           TEXT,
    site_name        TEXT,
    platform         TEXT NOT NULL DEFAULT 'news',
    source_id        TEXT NOT NULL,
    published_at     TEXT,
    first_seen_at    TEXT NOT NULL,
    last_seen_at     TEXT NOT NULL,
    title_fp         TEXT NOT NULL DEFAULT '',
    metrics          TEXT NOT NULL DEFAULT '{}',
    image_url        TEXT,
    raw              TEXT NOT NULL DEFAULT '{}'
  );
  CREATE INDEX IF NOT EXISTS idx_items_seen ON items(first_seen_at);
  CREATE INDEX IF NOT EXISTS idx_items_fp ON items(title_fp);
  CREATE INDEX IF NOT EXISTS idx_items_content_pending ON items(id) WHERE content_status = 'pending';

  CREATE TABLE IF NOT EXISTS mentions (
    id               INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id       INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    item_id          INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
    via              TEXT NOT NULL DEFAULT 'search',
    query            TEXT,
    terms            TEXT NOT NULL DEFAULT '[]',
    matched_at       TEXT NOT NULL,
    published_at     TEXT NOT NULL,
    platform         TEXT NOT NULL DEFAULT 'news',
    ai_status        TEXT NOT NULL DEFAULT 'pending',
    ai_attempts      INTEGER NOT NULL DEFAULT 0,
    ai_next_at       TEXT,
    ai_error         TEXT,
    relevant         INTEGER,
    sentiment        INTEGER,
    category         TEXT,
    risk             TEXT,
    publisher        TEXT,
    ai_summary       TEXT,
    ai_reason        TEXT,
    ai_model         TEXT,
    ai_at            TEXT,
    manual_sentiment INTEGER,
    manual_relevant  INTEGER,
    state            TEXT NOT NULL DEFAULT 'new',
    note             TEXT,
    updated_at       TEXT NOT NULL,
    UNIQUE(project_id, item_id)
  );
  CREATE INDEX IF NOT EXISTS idx_mentions_project_pub ON mentions(project_id, published_at DESC);
  CREATE INDEX IF NOT EXISTS idx_mentions_updated ON mentions(updated_at, id);
  CREATE INDEX IF NOT EXISTS idx_mentions_item ON mentions(item_id);
  CREATE INDEX IF NOT EXISTS idx_mentions_ai_pending ON mentions(id) WHERE ai_status = 'pending';

  CREATE TABLE IF NOT EXISTS runs (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    kind        TEXT NOT NULL,
    project_id  INTEGER,
    source_id   TEXT,
    trigger     TEXT NOT NULL DEFAULT 'schedule',
    started_at  TEXT NOT NULL,
    finished_at TEXT,
    status      TEXT NOT NULL DEFAULT 'running',
    fetched     INTEGER NOT NULL DEFAULT 0,
    inserted    INTEGER NOT NULL DEFAULT 0,
    matched     INTEGER NOT NULL DEFAULT 0,
    error       TEXT,
    detail      TEXT NOT NULL DEFAULT '[]'
  );
  CREATE INDEX IF NOT EXISTS idx_runs_time ON runs(started_at DESC);
  CREATE INDEX IF NOT EXISTS idx_runs_project ON runs(project_id, started_at DESC);

  CREATE TABLE IF NOT EXISTS api_keys (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    name         TEXT NOT NULL,
    prefix       TEXT NOT NULL,
    key_hash     TEXT NOT NULL UNIQUE,
    scopes       TEXT NOT NULL DEFAULT '["read"]',
    project_ids  TEXT,
    created_at   TEXT NOT NULL,
    last_used_at TEXT,
    revoked_at   TEXT
  );
  `,
  /* v2：记录内容和命中来自哪一轮采集（run_id），舆情支持软删除（deleted_at）。
     软删除让删掉的条目再次被采集到时不会重新冒出来，也让开放接口的增量同步能告诉调用方「这条删了」。 */ `
  ALTER TABLE items ADD COLUMN run_id INTEGER;
  ALTER TABLE mentions ADD COLUMN run_id INTEGER;
  ALTER TABLE mentions ADD COLUMN deleted_at TEXT;
  CREATE INDEX IF NOT EXISTS idx_items_run ON items(run_id);
  CREATE INDEX IF NOT EXISTS idx_mentions_run ON mentions(run_id);
  `,
  /* v3：舆情简报（日报 / 周报）与推送渠道（企业微信、钉钉、飞书群机器人，自定义 Webhook）。
     scope = all 是全部项目的汇总简报（project_id 为空）；项目简报随项目一起删除。
     content 存统计与 AI 研判结果（JSON），markdown / text 是生成时渲染好的全文与纯文本，接口和推送直接用。 */ `
  CREATE TABLE IF NOT EXISTS briefs (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    scope        TEXT NOT NULL DEFAULT 'all',
    project_id   INTEGER REFERENCES projects(id) ON DELETE CASCADE,
    period       TEXT NOT NULL DEFAULT 'daily',
    end_day      TEXT NOT NULL,
    window_start TEXT NOT NULL,
    window_end   TEXT NOT NULL,
    title        TEXT NOT NULL,
    status       TEXT NOT NULL DEFAULT 'generating',
    trigger      TEXT NOT NULL DEFAULT 'manual',
    auto_push    INTEGER NOT NULL DEFAULT 0,
    content      TEXT,
    markdown     TEXT NOT NULL DEFAULT '',
    text         TEXT NOT NULL DEFAULT '',
    ai_model     TEXT,
    error        TEXT,
    push_log     TEXT NOT NULL DEFAULT '[]',
    created_at   TEXT NOT NULL,
    finished_at  TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_briefs_time ON briefs(id DESC);
  CREATE INDEX IF NOT EXISTS idx_briefs_project ON briefs(project_id, id DESC);
  CREATE INDEX IF NOT EXISTS idx_briefs_slot ON briefs(scope, project_id, period, end_day, trigger);

  CREATE TABLE IF NOT EXISTS brief_channels (
    id               INTEGER PRIMARY KEY AUTOINCREMENT,
    name             TEXT NOT NULL,
    type             TEXT NOT NULL,
    url_enc          TEXT NOT NULL,
    secret_enc       TEXT NOT NULL DEFAULT '',
    enabled          INTEGER NOT NULL DEFAULT 1,
    periods          TEXT NOT NULL DEFAULT '["daily","weekly"]',
    include_overview INTEGER NOT NULL DEFAULT 1,
    project_filter   TEXT NOT NULL DEFAULT '"none"',
    last_at          TEXT,
    last_ok          INTEGER,
    last_error       TEXT,
    created_at       TEXT NOT NULL,
    updated_at       TEXT NOT NULL
  );
  `,
  /* v4：AI 用量按天汇总（北京时间），用于「AI 消耗与成本」统计。
     peak 区分 DeepSeek 的高峰时段（工作日 9–12、14–18 点，价格是空闲时段的 2 倍），费用在展示时按当前单价估算。
     purpose：sentiment 研判 / brief 简报 / test 测试连接（按 Token 计费）；search 联网搜索 / fetch 正文兜底（按次计费，billable = 计费的成功调用）。 */ `
  CREATE TABLE IF NOT EXISTS ai_usage (
    day               TEXT NOT NULL,
    peak              INTEGER NOT NULL DEFAULT 0,
    purpose           TEXT NOT NULL,
    model             TEXT NOT NULL,
    calls             INTEGER NOT NULL DEFAULT 0,
    failed            INTEGER NOT NULL DEFAULT 0,
    items             INTEGER NOT NULL DEFAULT 0,
    prompt_tokens     INTEGER NOT NULL DEFAULT 0,
    cache_hit_tokens  INTEGER NOT NULL DEFAULT 0,
    completion_tokens INTEGER NOT NULL DEFAULT 0,
    billable          INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (day, peak, purpose, model)
  );
  `,
  /* v5：实时预警（微博 Cookie 失效、信息源连续失败、本机采集器离线等）。
     一个问题从出现到恢复是一条记录（status open → resolved）；推送渠道加 alerts 标记，勾选了才接收系统预警。 */ `
  ALTER TABLE brief_channels ADD COLUMN alerts INTEGER NOT NULL DEFAULT 0;
  CREATE TABLE IF NOT EXISTS alerts (
    id               INTEGER PRIMARY KEY AUTOINCREMENT,
    kind             TEXT NOT NULL,
    target           TEXT NOT NULL DEFAULT '',
    level            TEXT NOT NULL DEFAULT 'warning',
    status           TEXT NOT NULL DEFAULT 'open',
    title            TEXT NOT NULL,
    detail           TEXT NOT NULL DEFAULT '',
    opened_at        TEXT NOT NULL,
    last_notified_at TEXT,
    notify_count     INTEGER NOT NULL DEFAULT 0,
    resolved_at      TEXT,
    push_log         TEXT NOT NULL DEFAULT '[]'
  );
  CREATE INDEX IF NOT EXISTS idx_alerts_open ON alerts(status, kind, target);
  CREATE INDEX IF NOT EXISTS idx_alerts_time ON alerts(opened_at DESC);
  `,
  /* v6：数据多了以后的性能（实测 30 万条内容时，项目列表、统计、跨项目列表、按来源筛选慢 5–20 倍）。
     1. 正文和原始数据拆到 item_bodies：正文让 items 每行都很大，扫描时读哪一列都要读同样多的数据页；拆开后扫描内容表快约 8 倍。
     2. 舆情冗余一份标题指纹和来源：转载折叠、同组转载、按来源筛选与统计不用再关联内容表。
     3. 有效情感标签存成 label 列（触发器维护），可以建索引。
     4. 覆盖索引（查询只读索引、不回表）：按项目聚合、跨项目按时间、项目内按时间、按来源、近 7 天各来源命中、今日已研判；
        部分索引只收未删除的舆情，所以列里也放 deleted_at（SQLite 只有这样才认为索引包含了查询要的所有列）。 */ `
  CREATE TABLE IF NOT EXISTS item_bodies (
    item_id INTEGER PRIMARY KEY REFERENCES items(id) ON DELETE CASCADE,
    content TEXT NOT NULL DEFAULT '',
    raw     TEXT NOT NULL DEFAULT '{}'
  );
  INSERT INTO item_bodies (item_id, content, raw) SELECT id, content, raw FROM items WHERE content != '' OR raw NOT IN ('{}', '');
  ALTER TABLE items DROP COLUMN content;
  ALTER TABLE items DROP COLUMN raw;
  CREATE INDEX IF NOT EXISTS idx_items_source ON items(source_id, first_seen_at);
  CREATE INDEX IF NOT EXISTS idx_items_platform ON items(platform, first_seen_at);

  ALTER TABLE mentions ADD COLUMN title_fp TEXT NOT NULL DEFAULT '';
  ALTER TABLE mentions ADD COLUMN source_id TEXT NOT NULL DEFAULT '';
  ALTER TABLE mentions ADD COLUMN label TEXT NOT NULL DEFAULT 'pending';
  UPDATE mentions SET title_fp = COALESCE(i.title_fp, ''), source_id = COALESCE(i.source_id, ''), label = ${labelCase("mentions.")}
    FROM items i WHERE i.id = mentions.item_id;
  CREATE TRIGGER IF NOT EXISTS trg_mentions_label_insert AFTER INSERT ON mentions
    WHEN NEW.label IS NOT ${labelCase("NEW.")}
  BEGIN
    UPDATE mentions SET label = ${labelCase("NEW.")} WHERE id = NEW.id;
  END;
  CREATE TRIGGER IF NOT EXISTS trg_mentions_label_update AFTER UPDATE OF manual_relevant, relevant, manual_sentiment, sentiment, label ON mentions
    WHEN NEW.label IS NOT ${labelCase("NEW.")}
  BEGIN
    UPDATE mentions SET label = ${labelCase("NEW.")} WHERE id = NEW.id;
  END;

  CREATE INDEX IF NOT EXISTS idx_mentions_fp ON mentions(project_id, title_fp, deleted_at, id);
  CREATE INDEX IF NOT EXISTS idx_mentions_live ON mentions(project_id, label, state, ai_status, matched_at, title_fp, deleted_at) WHERE deleted_at IS NULL;
  CREATE INDEX IF NOT EXISTS idx_mentions_live_pub ON mentions(published_at, project_id, label, risk, deleted_at) WHERE deleted_at IS NULL;
  CREATE INDEX IF NOT EXISTS idx_mentions_live_project_pub ON mentions(project_id, published_at, label, platform, risk, category, source_id, deleted_at) WHERE deleted_at IS NULL;
  CREATE INDEX IF NOT EXISTS idx_mentions_live_source ON mentions(source_id, published_at, deleted_at) WHERE deleted_at IS NULL;
  CREATE INDEX IF NOT EXISTS idx_mentions_live_matched ON mentions(matched_at, source_id, deleted_at) WHERE deleted_at IS NULL;
  CREATE INDEX IF NOT EXISTS idx_mentions_ai_done ON mentions(ai_at) WHERE ai_status = 'done';
  -- 「内容有没有被项目命中」只查索引不回表（内容库的命中筛选、项目标签）
  DROP INDEX IF EXISTS idx_mentions_item;
  CREATE INDEX idx_mentions_item ON mentions(item_id, deleted_at);
  `,
  /* v7：项目级的作者 / 域名黑名单（全局黑名单存在 settings 里）；视频、笔记的热门评论（本机采集器带回，给 AI 研判用） */ `
  ALTER TABLE projects ADD COLUMN blocked_authors TEXT NOT NULL DEFAULT '[]';
  ALTER TABLE projects ADD COLUMN blocked_domains TEXT NOT NULL DEFAULT '[]';
  ALTER TABLE item_bodies ADD COLUMN comments TEXT NOT NULL DEFAULT '[]';
  `,
  /* v8：项目的点评页面（携程景点页等，本机采集器打开这些页面读取游客点评） */ `
  ALTER TABLE projects ADD COLUMN review_pages TEXT NOT NULL DEFAULT '[]';
  `,
  /* v9：西藏文旅专项。
     1. 内容的标注：地市（region 主要地市 / regions 提到的全部地市）、发布媒体（官方媒体库）、体裁、版面、风险子类；
        tags_manual 记人工改过的字段（重新标注时不覆盖），heavy_manual 是人工标的「重磅稿件」（NULL = 按规则）；
        tags_v 是标注规则的版本，地名表、媒体库改了以后后台按它重新标注；metrics_at 是互动数据最近一次更新的时间（核验用）。
     2. 报告（日报 / 周报 / 月报 / 专报，Word 版式与以往报告一致）。
     3. 补采任务：数字报按日期、微博账号按时间段补采历史。 */ `
  ALTER TABLE items ADD COLUMN region TEXT;
  ALTER TABLE items ADD COLUMN regions TEXT NOT NULL DEFAULT '[]';
  ALTER TABLE items ADD COLUMN media TEXT;
  ALTER TABLE items ADD COLUMN media_level TEXT;
  ALTER TABLE items ADD COLUMN genre TEXT;
  ALTER TABLE items ADD COLUMN section TEXT;
  ALTER TABLE items ADD COLUMN risk_tags TEXT NOT NULL DEFAULT '[]';
  ALTER TABLE items ADD COLUMN heavy_manual INTEGER;
  ALTER TABLE items ADD COLUMN tags_manual TEXT NOT NULL DEFAULT '[]';
  ALTER TABLE items ADD COLUMN tags_v INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE items ADD COLUMN metrics_at TEXT;
  UPDATE items SET metrics_at = last_seen_at WHERE metrics != '{}';
  CREATE INDEX IF NOT EXISTS idx_items_tags_v ON items(tags_v);
  CREATE INDEX IF NOT EXISTS idx_items_media ON items(media) WHERE media IS NOT NULL;

  CREATE TABLE IF NOT EXISTS reports (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    kind        TEXT NOT NULL,
    title       TEXT NOT NULL,
    issue_no    INTEGER NOT NULL DEFAULT 0,
    start_day   TEXT NOT NULL,
    end_day     TEXT NOT NULL,
    params      TEXT NOT NULL DEFAULT '{}',
    status      TEXT NOT NULL DEFAULT 'generating',
    content     TEXT,
    ai_model    TEXT,
    error       TEXT,
    created_at  TEXT NOT NULL,
    finished_at TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_reports_time ON reports(id DESC);

  CREATE TABLE IF NOT EXISTS backfills (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    source_id   TEXT NOT NULL,
    start_day   TEXT NOT NULL,
    end_day     TEXT NOT NULL,
    status      TEXT NOT NULL DEFAULT 'queued',
    cursor      TEXT,
    done        INTEGER NOT NULL DEFAULT 0,
    total       INTEGER NOT NULL DEFAULT 0,
    fetched     INTEGER NOT NULL DEFAULT 0,
    inserted    INTEGER NOT NULL DEFAULT 0,
    matched     INTEGER NOT NULL DEFAULT 0,
    error       TEXT,
    created_at  TEXT NOT NULL,
    updated_at  TEXT NOT NULL,
    finished_at TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_backfills_status ON backfills(status, id);
  `,
  /* v10：项目的 AI 研判口径。ai_role 替换默认的「文旅项目舆情分析员」角色，ai_prompt 是补充研判口径（例如某个词在本项目里指什么）；都留空时提示词与以前一样 */ `
  ALTER TABLE projects ADD COLUMN ai_role TEXT NOT NULL DEFAULT '';
  ALTER TABLE projects ADD COLUMN ai_prompt TEXT NOT NULL DEFAULT '';
  `,
  /* v11：本机采集器可以有多台（每台电脑一条）：各自的心跳、负责的平台、各平台的登录状态。
     id 是采集器自己生成的本机编号；旧版脚本没有编号，记在 'legacy' 上（以前 settings 里只记一台，搬过来）。
     sites 为 NULL 表示负责全部平台（旧版脚本）；state 是采集器上报的运行状态（采集中、暂停、下一轮时间）。 */ `
  CREATE TABLE IF NOT EXISTS collectors (
    id               TEXT PRIMARY KEY,
    name             TEXT NOT NULL DEFAULT '',
    os               TEXT NOT NULL DEFAULT '',
    version          TEXT NOT NULL DEFAULT '',
    kind             TEXT NOT NULL DEFAULT '',
    ip               TEXT NOT NULL DEFAULT '',
    key_id           INTEGER,
    sites            TEXT,
    site_status      TEXT NOT NULL DEFAULT '{}',
    interval_minutes INTEGER,
    heartbeat_at     TEXT,
    state            TEXT NOT NULL DEFAULT '{}',
    first_seen_at    TEXT NOT NULL,
    last_seen_at     TEXT NOT NULL
  );
  INSERT OR IGNORE INTO collectors (id, first_seen_at, last_seen_at, heartbeat_at, interval_minutes, site_status)
    SELECT 'legacy', json_extract(ls.value, '$'), json_extract(ls.value, '$'),
           json_extract(st.value, '$.heartbeatAt'), json_extract(st.value, '$.intervalMinutes'),
           COALESCE(json_extract(st.value, '$.sites'), '{}')
    FROM settings ls LEFT JOIN settings st ON st.key = 'collector_status'
    WHERE ls.key = 'collector_last_seen' AND json_extract(ls.value, '$') IS NOT NULL;
  DELETE FROM settings WHERE key IN ('collector_last_seen', 'collector_status');
  `,
];

export function dbPath(): string {
  const p = config.databasePath;
  return p === ":memory:" ? p : resolve(process.cwd(), p);
}

export function getDb(): DatabaseSync {
  if (db) return db;
  const path = dbPath();
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec("PRAGMA busy_timeout = 20000;");
  // WAL 模式下 NORMAL 是官方推荐的设置：断电最多丢最后几个事务，不会损坏数据库
  db.exec("PRAGMA synchronous = NORMAL;");
  // 页缓存 64 MB、内存映射 256 MB（只是地址空间，实际占用由系统按需分配和回收）
  db.exec("PRAGMA cache_size = -65536;");
  if (path !== ":memory:") db.exec("PRAGMA mmap_size = 268435456;");
  return db;
}

/** 执行迁移到最新（target 只给测试用：停在旧版本，用来验证升级） */
export function migrate(target = MIGRATIONS.length): number {
  const conn = getDb();
  const row = conn.prepare("PRAGMA user_version").get() as { user_version: number } | undefined;
  const current = Number(row?.user_version ?? 0);
  for (let v = current; v < target; v += 1) {
    if (v === 5 && current > 0) console.log("[yuqing] 正在优化数据库结构（拆分正文、建索引），只做这一次：数万条内容约几秒，几十万条约一两分钟……");
    conn.exec("BEGIN");
    try {
      conn.exec(MIGRATIONS[v]!);
      conn.exec(`PRAGMA user_version = ${v + 1}`);
      conn.exec("COMMIT");
    } catch (err) {
      conn.exec("ROLLBACK");
      throw err;
    }
  }
  if (current > 0 && current < target) {
    // 结构变了，更新统计信息（抽样，很快），查询规划器才会选对新索引
    conn.exec("PRAGMA optimize = 0x10002");
    if (current < 6 && target >= 6) compactAfterSplit(conn);
  }
  return Math.max(current, target);
}

/** v6 把正文挪走后，原来的位置成了空闲页（约占文件的三分之一），整理一次把文件缩回去；空间不够等失败时不影响启动 */
function compactAfterSplit(conn: DatabaseSync): void {
  const num = (sql: string) => Number(Object.values(conn.prepare(sql).get() ?? {})[0] ?? 0);
  const pages = num("PRAGMA page_count");
  const free = num("PRAGMA freelist_count");
  if (free < 2560 || free < pages / 5) return; // 空闲不到 10 MB 或不到两成就不整理
  const t = Date.now();
  try {
    conn.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    conn.exec("VACUUM");
    console.log(`[yuqing] 数据库整理完成，回收 ${Math.round((free * num("PRAGMA page_size")) / 1048576)} MB，用时 ${Math.round((Date.now() - t) / 1000)} 秒`);
  } catch (err) {
    console.warn(`[yuqing] 数据库整理未完成（不影响使用，空闲空间会被新数据复用）：${(err as Error).message}`);
  } finally {
    conn.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  }
}

/** 测试用：关闭并丢弃当前连接（内存库会随之清空）。 */
export function closeDb(): void {
  db?.close();
  db = null;
}

export function all<T>(sql: string, ...params: Param[]): T[] {
  return getDb().prepare(sql).all(...params) as T[];
}

export function get<T>(sql: string, ...params: Param[]): T | undefined {
  return getDb().prepare(sql).get(...params) as T | undefined;
}

export function run(sql: string, ...params: Param[]): { changes: number; lastInsertRowid: number } {
  const r = getDb().prepare(sql).run(...params);
  return { changes: Number(r.changes), lastInsertRowid: Number(r.lastInsertRowid) };
}

let txDepth = 0;
/** 事务：嵌套调用时只有最外层真正提交。 */
export function tx<T>(fn: () => T): T {
  const conn = getDb();
  if (txDepth > 0) return fn();
  conn.exec("BEGIN IMMEDIATE");
  txDepth += 1;
  try {
    const out = fn();
    conn.exec("COMMIT");
    return out;
  } catch (err) {
    conn.exec("ROLLBACK");
    throw err;
  } finally {
    txDepth -= 1;
  }
}

export function nowIso(): string {
  return new Date().toISOString();
}

export function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function getSetting<T>(key: string, fallback: T): T {
  const row = get<{ value: string }>("SELECT value FROM settings WHERE key = ?", key);
  return row ? parseJson<T>(row.value, fallback) : fallback;
}

export function setSetting(key: string, value: unknown): void {
  run(
    `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    key,
    JSON.stringify(value),
    nowIso(),
  );
}
