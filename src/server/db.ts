import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { config } from "./config.ts";

export type Param = string | number | bigint | null | Uint8Array;

let db: DatabaseSync | null = null;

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
  db.exec("PRAGMA cache_size = -16000;");
  return db;
}

export function migrate(): number {
  const conn = getDb();
  const row = conn.prepare("PRAGMA user_version").get() as { user_version: number } | undefined;
  const current = Number(row?.user_version ?? 0);
  for (let v = current; v < MIGRATIONS.length; v += 1) {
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
  return MIGRATIONS.length;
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
