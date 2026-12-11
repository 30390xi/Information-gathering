import { test } from "node:test";
import assert from "node:assert/strict";
import { runPool } from "../src/server/lib/pool.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** 记下每个任务的开始、结束顺序，和同时在跑的最多有几个 */
function tracker() {
  const log: string[] = [];
  let active = 0;
  const t = {
    log,
    peak: 0,
    run: async (name: string, ms: number, result: boolean | Error = true): Promise<boolean> => {
      log.push(`start ${name}`);
      active += 1;
      t.peak = Math.max(t.peak, active);
      await sleep(ms);
      active -= 1;
      log.push(`end ${name}`);
      if (result instanceof Error) throw result;
      return result;
    },
  };
  return t;
}

test("runPool：最多同时跑 N 个，哪个跑完了就接着开始下一个", async () => {
  const t = tracker();
  const items = [
    { n: "a", ms: 300 },
    { n: "b", ms: 5 },
    { n: "c", ms: 5 },
    { n: "d", ms: 5 },
    { n: "e", ms: 5 },
  ];
  assert.equal(await runPool(items, 2, (x) => t.run(x.n, x.ms)), true);
  assert.equal(t.peak, 2);
  assert.deepEqual(t.log, ["start a", "start b", "end b", "start c", "end c", "start d", "end d", "start e", "end e", "end a"], "a 很慢，另一路把 b–e 依次跑完，不等 a");
});

test("runPool：并发 1 就是一个接一个；并发数不合法按 1；并发比任务多只开任务数那么多路；没有任务返回 true", async () => {
  const t = tracker();
  assert.equal(await runPool([1, 2, 3], 1, (x) => t.run(String(x), 1)), true);
  assert.deepEqual(t.log, ["start 1", "end 1", "start 2", "end 2", "start 3", "end 3"]);
  for (const c of [0, -3, Number.NaN, 0.5]) {
    const u = tracker();
    assert.equal(await runPool([1, 2], c, (x) => u.run(String(x), 1)), true);
    assert.deepEqual([u.peak, u.log.length], [1, 4], String(c));
  }
  const v = tracker();
  await runPool([1, 2], 10, (x) => v.run(String(x), 1));
  assert.equal(v.peak, 2);
  assert.equal(await runPool([], 3, async () => false), true);
});

test("runPool：有任务返回 false 就不再开始新任务，已经开始的照常跑完", async () => {
  const t = tracker();
  const items = [
    { n: "a", ms: 40, ok: true },
    { n: "b", ms: 5, ok: false },
    { n: "c", ms: 5, ok: true },
    { n: "d", ms: 5, ok: true },
  ];
  assert.equal(await runPool(items, 2, (x) => t.run(x.n, x.ms, x.ok)), false);
  assert.deepEqual(t.log, ["start a", "start b", "end b", "end a"], "b 失败后 c、d 不再开始，a 照常跑完");
});

test("runPool：有任务抛错，等在跑的都结束了再抛出，期间不再开始新任务", async () => {
  const t = tracker();
  const items = [
    { n: "a", ms: 40 },
    { n: "b", ms: 5, err: new Error("boom") },
    { n: "c", ms: 5 },
  ];
  await assert.rejects(
    runPool(items, 2, (x) => t.run(x.n, x.ms, x.err ?? true)),
    /boom/,
  );
  assert.deepEqual(t.log, ["start a", "start b", "end b", "end a"], "b 抛错时 a 还在跑：等 a 结束才抛，c 不再开始");
});
