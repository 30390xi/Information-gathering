/**
 * 全文索引维护：items_fts（FTS5 + trigram 分词，contentless，只存归一化后的倒排）。
 *
 * 写入路径：items 的插入/改标题摘要正文触发器把 id 记进 search_dirty，
 * 这里批量取出来做 JS 归一化（繁转简、全角转半角、小写）再写索引。
 * 每次入库后同步追一小批，大批量（首次升级的存量数据）交给后台分批跑，不长时间占住事件循环。
 */
import { all, get, getDb, run } from "../db.ts";
import { CONTENT_CAP } from "./rule.ts";
import { normText } from "./text.ts";

export function searchBody(summary: string | null | undefined, content: string | null | undefined): string {
  return normText(`${summary ?? ""}\n${(content ?? "").slice(0, CONTENT_CAP)}`);
}

/** 处理最多 limit 条待索引条目，返回处理条数。 */
export function syncSearchIndex(limit = 400): number {
  const rows = all<{ id: number; title: string; summary: string | null; content: string | null }>(
    `SELECT d.item_id AS id, i.title, i.summary, i.content
       FROM search_dirty d JOIN items i ON i.id = d.item_id
      ORDER BY d.item_id LIMIT ?`,
    limit,
  );
  if (!rows.length) {
    // 条目已被删除但脏记录残留（理论上触发器会顺手清掉，这里兜底）
    run("DELETE FROM search_dirty WHERE item_id NOT IN (SELECT id FROM items)");
    return 0;
  }
  const db = getDb();
  const del = db.prepare("DELETE FROM items_fts WHERE rowid = ?");
  const ins = db.prepare("INSERT INTO items_fts (rowid, title, body) VALUES (?, ?, ?)");
  const clear = db.prepare("DELETE FROM search_dirty WHERE item_id = ?");
  db.exec("BEGIN");
  try {
    for (const r of rows) {
      del.run(r.id);
      ins.run(r.id, normText(r.title), searchBody(r.summary, r.content));
      clear.run(r.id);
    }
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
  return rows.length;
}

export function pendingIndexCount(): number {
  return get<{ n: number }>("SELECT COUNT(*) AS n FROM search_dirty")?.n ?? 0;
}

export function searchIndexStats(): { pending: number; items: number; ready: boolean } {
  const pending = pendingIndexCount();
  const items = get<{ n: number }>("SELECT COUNT(*) AS n FROM items")?.n ?? 0;
  return { pending, items, ready: pending === 0 };
}

let draining = false;

/** 后台把积压的索引分批追平：每批 400 条，批间让出事件循环。 */
export function drainSearchIndex(log: (m: string) => void = () => undefined): void {
  if (draining) return;
  draining = true;
  let total = 0;
  const step = () => {
    try {
      const n = syncSearchIndex(400);
      total += n;
      if (n > 0) {
        setTimeout(step, 15);
        return;
      }
      if (total > 0) log(`[radar] 全文索引已追平，本轮处理 ${total} 条`);
    } catch (err) {
      log(`[radar] 全文索引失败: ${err instanceof Error ? err.message : String(err)}`);
    }
    draining = false;
  };
  step();
}

/** 完全重建（运维兜底：比如手动改过 items 表或怀疑索引损坏）。 */
export function rebuildSearchIndex(): number {
  run("DELETE FROM items_fts");
  run("INSERT OR IGNORE INTO search_dirty (item_id) SELECT id FROM items");
  let total = 0;
  for (;;) {
    const n = syncSearchIndex(1000);
    total += n;
    if (!n) break;
  }
  return total;
}
