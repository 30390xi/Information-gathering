/**
 * 采集结果的批量管理：舆情条目（已读、标为不相关、改分、重新研判、删除 / 恢复）
 * 与内容库（删除、重新匹配、补抓正文）。
 *
 * 舆情条目的删除是软删除：条目进回收站，可以恢复；再次采集到同一篇内容也不会重新出现。
 * 内容库的删除是真删除：内容和它在各项目里的命中一起删掉，以后再次采集到会重新入库。
 * 采集记录的删除只删记录本身，这一轮采集到的内容和舆情不受影响。
 */
import { get, nowIso, run } from "./db.ts";
import { requeueMentions } from "./ai/sentiment.ts";
import { kickWorkers, rematchItem } from "./collect/runner.ts";
import { NO_FETCH_PLATFORMS } from "./collect/store.ts";
import type { ItemBatchAction, MentionBatchAction } from "../shared/types.ts";

export const MAX_BATCH = 500;

export function cleanIds(input: unknown): number[] {
  if (!Array.isArray(input)) throw new Error("请提供要操作的条目 ids");
  const ids = [...new Set(input.map(Number).filter((n) => Number.isInteger(n) && n > 0))];
  if (ids.length > MAX_BATCH) throw new Error(`一次最多操作 ${MAX_BATCH} 条`);
  return ids;
}

const MENTION_ACTIONS = new Set<MentionBatchAction>(["read", "unread", "irrelevant", "restoreAi", "score", "reanalyze", "delete", "restore"]);
const ITEM_ACTIONS = new Set<ItemBatchAction>(["delete", "rematch", "fetchContent"]);

export function batchMentions(rawIds: unknown, action: unknown, score?: unknown): number {
  if (!MENTION_ACTIONS.has(action as MentionBatchAction)) throw new Error("不支持的操作");
  const ids = cleanIds(rawIds);
  if (!ids.length) return 0;
  const inList = `id IN (${ids.map(() => "?").join(",")})`;
  const now = nowIso();
  switch (action as MentionBatchAction) {
    case "read":
      return run(`UPDATE mentions SET state = 'read' WHERE ${inList} AND deleted_at IS NULL`, ...ids).changes;
    case "unread":
      return run(`UPDATE mentions SET state = 'new' WHERE ${inList} AND deleted_at IS NULL`, ...ids).changes;
    case "irrelevant":
      return run(`UPDATE mentions SET manual_relevant = 0, updated_at = ? WHERE ${inList} AND deleted_at IS NULL`, now, ...ids).changes;
    case "restoreAi":
      return run(`UPDATE mentions SET manual_relevant = NULL, manual_sentiment = NULL, updated_at = ? WHERE ${inList} AND deleted_at IS NULL`, now, ...ids).changes;
    case "score": {
      const s = Math.round(Number(score));
      if (!(s >= 1 && s <= 5)) throw new Error("分数必须是 1–5");
      return run(`UPDATE mentions SET manual_sentiment = ?, manual_relevant = 1, updated_at = ? WHERE ${inList} AND deleted_at IS NULL`, s, now, ...ids).changes;
    }
    case "reanalyze":
      return requeueMentions({ ids });
    case "delete":
      return run(`UPDATE mentions SET deleted_at = ?, updated_at = ? WHERE ${inList} AND deleted_at IS NULL`, now, now, ...ids).changes;
    case "restore":
      return run(`UPDATE mentions SET deleted_at = NULL, updated_at = ? WHERE ${inList} AND deleted_at IS NOT NULL`, now, ...ids).changes;
  }
}

export function batchItems(rawIds: unknown, action: unknown): number {
  if (!ITEM_ACTIONS.has(action as ItemBatchAction)) throw new Error("不支持的操作");
  const ids = cleanIds(rawIds);
  if (!ids.length) return 0;
  const inList = `id IN (${ids.map(() => "?").join(",")})`;
  switch (action as ItemBatchAction) {
    case "delete":
      // 外键级联：各项目里的命中记录一起删除
      return run(`DELETE FROM items WHERE ${inList}`, ...ids).changes;
    case "rematch": {
      let added = 0;
      for (const id of ids) added += rematchItem(id);
      if (added) kickWorkers();
      return added;
    }
    case "fetchContent": {
      // 微博、抖音、小红书、视频、点评的内容就在列表里，投诉的详情页要登录：都不另抓详情页
      const skip = [...NO_FETCH_PLATFORMS];
      const n = run(
        `UPDATE items SET content_status = 'pending', content_attempts = 0
          WHERE ${inList} AND content_status IN ('none', 'failed') AND platform NOT IN (${skip.map(() => "?").join(", ")})`,
        ...ids,
        ...skip,
      ).changes;
      if (n) kickWorkers();
      return n;
    }
  }
}

/**
 * 删除采集记录：只删记录本身，这一轮采集到的内容和舆情照常保留（它们记的批次号留着，只是查不到对应的记录，
 * 和 90 天到期自动清理的效果一样）。进行中的不能删：采集结束时还要把结果写回这条记录。
 */
export function deleteRuns(rawIds: unknown): { deleted: number; running: number } {
  const ids = cleanIds(rawIds);
  if (!ids.length) return { deleted: 0, running: 0 };
  const inList = `id IN (${ids.map(() => "?").join(",")})`;
  const running = get<{ n: number }>(`SELECT COUNT(*) AS n FROM runs WHERE ${inList} AND status = 'running'`, ...ids)?.n ?? 0;
  const deleted = run(`DELETE FROM runs WHERE ${inList} AND status != 'running'`, ...ids).changes;
  return { deleted, running };
}
