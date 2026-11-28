// Hand-built symbolic traces for solver-side tests.
import { numLit, strLit, SymKind, SymOp, type NumberSort, type SymTrace } from "../src/index.ts";

export class TraceBuilder {
  readonly trace: SymTrace = { vars: [], nodes: [0], strs: [], trace: [], events: [], truncated: false };

  #push(op: SymOp, kind: SymKind, a = 0, b = 0, c = 0): number {
    return this.trace.nodes.push([op, kind, a, b, c]) - 1;
  }

  var(name: string, kind: SymKind, concrete: number | string): number {
    const i = this.trace.vars.length;
    const node = this.#push(SymOp.VAR, kind, i);
    this.trace.vars.push({ name, kind, node, concrete });
    return node;
  }

  num(n: number): number {
    return this.#push(SymOp.NUM, SymKind.NUM, 0, 0, n);
  }

  str(s: string): number {
    return this.#push(SymOp.STR, SymKind.STR, 0, 0, this.trace.strs.push(s) - 1);
  }

  bool(b: boolean): number {
    return this.#push(SymOp.BOOL, SymKind.BOOL, 0, 0, b ? 1 : 0);
  }

  op(op: SymOp, kind: SymKind, a: number, b = 0): number {
    return this.#push(op, kind, a, b);
  }

  /** an op whose second operand is the pair (x, y): indexOf, slice, ... */
  op3(op: SymOp, kind: SymKind, a: number, x: number, y: number): number {
    return this.#push(op, kind, a, this.#push(SymOp.PAIR, SymKind.NUM, x, y));
  }
}

/** an SMT literal for a variable's value */
export function literal(v: unknown, sort: NumberSort): string {
  return typeof v === "boolean" ? String(v) : typeof v === "string" ? strLit(v) : numLit(v as number, sort).s;
}

/** deterministic pseudo-random numbers (mulberry32) */
export function random(seed: number) {
  const next = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    int: (lo: number, hi: number) => lo + Math.floor(next() * (hi - lo + 1)),
    pick: <T>(xs: readonly T[]) => xs[Math.floor(next() * xs.length)]!,
    chance: (p: number) => next() < p,
  };
}
