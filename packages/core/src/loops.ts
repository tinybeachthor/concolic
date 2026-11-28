// Loops in a path, so a query can leave them out.
//
// A trace is one path, so a loop arrives unrolled: conditions per iteration.
// When the exact query for a branch side fails, the side may still be
// reachable with other iterations, and the session asks again without the
// loops' conditions. That query is weaker than the exact one: unsat proves
// the exact query unsat too, while a model is only a candidate input, to be
// run.
import type { SourceRange, StaticLoop } from "../../frontend/src/index.ts";

/** a loop a branch site lies in */
export interface LoopAt {
  loop: string;
  /** the branch is the loop's condition and went false: the loop was left */
  exits: boolean;
}

/**
 * Of a file's `loops`, those a branch at `line`:`column` going `taken` lies
 * in, named after the file's `key`.
 */
export function loopsAt(loops: readonly StaticLoop[], key: string, line: number, column: number, taken: boolean): LoopAt[] {
  const within = (r: SourceRange) =>
    (line > r.line || (line === r.line && column >= r.column)) && (line < r.endLine || (line === r.endLine && column < r.endColumn));
  return loops
    .filter(within)
    .map((l) => ({ loop: `${key}:${l.line}:${l.column}`, exits: !taken && !!l.condition && within(l.condition) }));
}

/** one execution of a loop within a path */
export interface LoopSpan {
  loop: string;
  /** trace indices of its first and last entry, calls it made included */
  from: number;
  to: number;
}

/**
 * The loops of the path before `depth`. `at(i)` names the loops the site of
 * trace entry `i` lies in; `at(depth)` is the branch being flipped, and a
 * loop containing it is still running. Entries between two of a loop's own
 * belong to it (the functions its body calls).
 */
export function findLoops(depth: number, at: (i: number) => readonly LoopAt[]): LoopSpan[] {
  const out: LoopSpan[] = [];
  const open = new Map<string, LoopSpan>();
  for (let i = 0; i < depth; i++) {
    for (const { loop, exits } of at(i)) {
      let span = open.get(loop);
      if (!span) open.set(loop, (span = { loop, from: i, to: i }));
      span.to = i;
      if (exits) {
        out.push(span);
        open.delete(loop);
      }
    }
  }
  const running = new Set(open.size ? at(depth).map((l) => l.loop) : []);
  for (const span of open.values()) {
    if (running.has(span.loop)) span.to = depth - 1;
    out.push(span);
  }
  return out.sort((a, b) => a.from - b.from);
}

/** the trace indices that belong to some loop */
export function loopEntries(spans: readonly LoopSpan[]): Set<number> {
  const out = new Set<number>();
  for (const s of spans) for (let i = s.from; i <= s.to; i++) out.add(i);
  return out;
}
