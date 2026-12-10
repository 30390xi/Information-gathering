/**
 * Aho–Corasick 多模式匹配：一次扫描文本，找出一大批关键词里哪些出现过。
 *
 * 关键词库有上千个词（地名、景区、风险词），逐个 indexOf 要把正文扫上千遍；
 * 自动机只扫一遍，耗时只和正文长度有关。文本和模式都要先经过 normText 归一化。
 * 词边界规则与 lib/text.ts 的 findTerm 一致：以字母数字开头 / 结尾的词要求词边界，前缀词（结尾 *）只要求左边界。
 */
import { isWordChar } from "./text.ts";

export type AcPattern = { norm: string; leftBoundary: boolean; rightBoundary: boolean };

type Node = { next: Map<string, number>; fail: number; out: number[] };

export class AhoCorasick {
  private nodes: Node[] = [{ next: new Map(), fail: 0, out: [] }];
  readonly patterns: AcPattern[];

  constructor(patterns: AcPattern[]) {
    this.patterns = patterns;
    patterns.forEach((p, index) => {
      if (!p.norm) return;
      let cur = 0;
      for (const ch of p.norm) {
        let nxt = this.nodes[cur]!.next.get(ch);
        if (nxt === undefined) {
          nxt = this.nodes.length;
          this.nodes.push({ next: new Map(), fail: 0, out: [] });
          this.nodes[cur]!.next.set(ch, nxt);
        }
        cur = nxt;
      }
      this.nodes[cur]!.out.push(index);
    });
    // 广度优先建失败指针
    const queue: number[] = [];
    for (const child of this.nodes[0]!.next.values()) queue.push(child);
    for (let qi = 0; qi < queue.length; qi += 1) {
      const u = queue[qi]!;
      for (const [ch, v] of this.nodes[u]!.next) {
        let f = this.nodes[u]!.fail;
        while (f !== 0 && !this.nodes[f]!.next.has(ch)) f = this.nodes[f]!.fail;
        const target = this.nodes[f]!.next.get(ch);
        this.nodes[v]!.fail = target !== undefined && target !== v ? target : 0;
        this.nodes[v]!.out.push(...this.nodes[this.nodes[v]!.fail]!.out);
        queue.push(v);
      }
    }
  }

  get size(): number {
    return this.patterns.length;
  }

  /**
   * 扫描一段（已归一化的）文本，onHit(模式下标, 起点, 终点) 在每处满足词边界的命中时调用；
   * 回调返回 true 时提前结束。按码点扫描，下标是 UTF-16 下标。
   */
  scan(text: string, onHit: (index: number, start: number, end: number) => boolean | void): void {
    let state = 0;
    let pos = 0;
    for (const ch of text) {
      const at = pos;
      pos += ch.length;
      while (state !== 0 && !this.nodes[state]!.next.has(ch)) state = this.nodes[state]!.fail;
      state = this.nodes[state]!.next.get(ch) ?? 0;
      const outs = this.nodes[state]!.out;
      if (!outs.length) continue;
      for (const index of outs) {
        const p = this.patterns[index]!;
        const end = at + ch.length;
        const start = end - p.norm.length;
        if (p.leftBoundary && isWordChar(text[start - 1])) continue;
        if (p.rightBoundary && isWordChar(text[end])) continue;
        if (onHit(index, start, end) === true) return;
      }
    }
  }

  /** 文本里出现过的模式下标 */
  present(text: string, into: Set<number> = new Set()): Set<number> {
    if (!text || this.nodes.length === 1) return into;
    this.scan(text, (index) => {
      into.add(index);
    });
    return into;
  }
}
