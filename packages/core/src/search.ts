// Search for a model by branch distance, for queries the solver gave up on.
//
// Every branch condition of a path is an expression over the input
// variables (SymTrace), and evaluate.ts computes it for concrete values. A
// violated condition has a distance: how far its operands are from making it
// hold (|a - b| for a == b, a - b + 1 for a < b, the unmatched characters of
// a prefix, ...). Search changes the variables to drive the distances to
// zero, Korel's alternating variable method with two cheaper moves first:
//
//   input-to-state  set a variable to a constant or operand value of the
//                   violated condition (REDQUEEN), or splice it into a string
//   linear fit      one probe of how the condition's difference moves with a
//                   variable, then the step that should close it
//   AVM             +-1 on one dimension (a number, a string's length, one
//                   character code), doubling while it keeps improving
//
// The evaluator is loose (JavaScript's own division, bitwise ops, regexes),
// so a model is a candidate: it is returned only when every condition holds
// under that evaluation, and the run of the program is the check. A
// condition it cannot evaluate stops the search at once.
import { Evaluator, type Value } from "./evaluate.ts";
import type { ModelValue } from "./solver.ts";
import { SymKind, SymOp, toNumber, type SymNode, type SymTrace } from "./sym.ts";

export interface SearchVar {
  name: string;
  kind: number;
  start: ModelValue;
}

export interface SearchProblem {
  trace: SymTrace;
  /** conditions that must all hold, in path order */
  atoms: readonly { node: number; taken: boolean }[];
  /** the variables search may change */
  vars: readonly SearchVar[];
  /** the value of any other variable */
  env: (name: string) => Value | undefined;
  /** a value moved into what the variable may be, or undefined if none */
  project: (name: string, value: ModelValue) => ModelValue | undefined;
  maxEvals: number;
  maxMs: number;
}

export type SearchEnd = "solved" | "blocked" | "stalled" | "budget";

export interface SearchResult {
  end: SearchEnd;
  values?: Map<string, ModelValue>;
  evals: number;
  ms: number;
  /** the op that could not be evaluated ("blocked") */
  blocked?: number;
  /** which move found the model */
  move?: "start" | "i2s" | "linear" | "edit" | "avm";
}

/** strings are not grown past this */
const MAX_LEN = 256;
/** characters per string AVM tries per pass */
const MAX_CHARS = 64;

/**
 * violated conditions, the first one's position from the end of the path
 * (earlier conditions stay satisfied while later ones are worked on), then
 * the sum of log(1 + distance) over them
 */
type Score = [number, number, number];

const better = (a: Score, b: Score) =>
  a[0] < b[0] || (a[0] === b[0] && (a[1] < b[1] || (a[1] === b[1] && a[2] < b[2] - 1e-12)));

class Budget extends Error {}

const num = (v: Value | undefined): number | undefined =>
  typeof v === "number" ? v : typeof v === "boolean" ? Number(v) : undefined;

/** mismatch of b against a, character by character, plus the length difference */
function strDistance(a: string, b: string): number {
  let d = 2 * Math.abs(a.length - b.length);
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const x = a.charCodeAt(i);
    const y = b.charCodeAt(i);
    if (x !== y) d += 1 + Math.abs(x - y) / 65536;
  }
  return d;
}

/** how far `s` is from starting with `p` */
function prefixDistance(s: string, p: string): number {
  let d = 2 * Math.max(0, p.length - s.length);
  for (let i = 0; i < Math.min(s.length, p.length); i++) {
    const x = s.charCodeAt(i);
    const y = p.charCodeAt(i);
    if (x !== y) d += 1 + Math.abs(x - y) / 65536;
  }
  return d;
}

function popcount(x: number): number {
  let n = 0;
  for (x >>>= 0; x; x >>>= 1) n += x & 1;
  return n;
}

const BITWISE = new Set<number>([SymOp.BNOT, SymOp.SHL, SymOp.SAR, SymOp.SHR, SymOp.BAND, SymOp.BOR, SymOp.BXOR]);

const reverse = (s: string) => [...s].reverse().join("");

/** how far `s` is from containing `p`: the best window */
function containsDistance(s: string, p: string): number {
  if (p.length > s.length) return prefixDistance(s, p);
  let best = Infinity;
  for (let i = 0; i + p.length <= s.length && best > 0; i++) best = Math.min(best, prefixDistance(s.slice(i, i + p.length), p));
  return best;
}

const NEGATED: Record<number, number> = { [SymOp.LT]: SymOp.GE, [SymOp.LE]: SymOp.GT, [SymOp.GT]: SymOp.LE, [SymOp.GE]: SymOp.LT };

/**
 * How far node `id` is from being `want`: 0 if it is, undefined if the
 * evaluator cannot tell.
 */
export function branchDistance(ev: Evaluator, nodes: SymTrace["nodes"], id: number, want: boolean, hamming = false): number | undefined {
  let node = nodes[id];
  while (node && node[0] === SymOp.LNOT) {
    want = !want;
    id = node[2];
    node = nodes[id];
  }
  if (!node) return undefined;
  const truth = () => {
    const t = ev.truth(id);
    return t === undefined ? undefined : t === want ? 0 : 1;
  };
  const [op, , a, b] = node as SymNode;
  switch (op) {
    case SymOp.LT:
    case SymOp.LE:
    case SymOp.GT:
    case SymOp.GE: {
      const l = num(ev.value(a));
      const r = num(ev.value(b));
      if (l === undefined || r === undefined) return truth();
      const o = want ? op : NEGATED[op]!;
      const eps = Number.isInteger(l) && Number.isInteger(r) ? 1 : 1e-9;
      if (o === SymOp.LT) return l < r ? 0 : l - r + eps;
      if (o === SymOp.LE) return l <= r ? 0 : l - r;
      if (o === SymOp.GT) return l > r ? 0 : r - l + eps;
      return l >= r ? 0 : r - l;
    }
    case SymOp.EQ:
    case SymOp.NE:
    case SymOp.SEQ:
    case SymOp.SNE: {
      const x = ev.value(a);
      const y = ev.value(b);
      if (x === undefined || y === undefined) return undefined;
      const equal = (op === SymOp.EQ || op === SymOp.SEQ) === want;
      if (!equal) return truth();
      if (typeof x === "string" && typeof y === "string") return strDistance(x, y);
      const l = num(x);
      const r = num(y);
      if (l === undefined || r === undefined || (op === SymOp.SEQ && typeof x !== typeof y)) return truth();
      // values built bit by bit are near where few bits differ
      if (hamming && (l | 0) === l && (r | 0) === r) return popcount(l ^ r);
      return Math.abs(l - r);
    }
    case SymOp.STARTS:
    case SymOp.ENDS:
    case SymOp.INCLUDES: {
      if (!want) return truth();
      const s = ev.value(a);
      const p = ev.value(b);
      if (typeof s !== "string" || typeof p !== "string") return truth();
      if (op === SymOp.STARTS) return prefixDistance(s, p);
      if (op === SymOp.ENDS) return prefixDistance(reverse(s), reverse(p));
      return containsDistance(s, p);
    }
    default:
      return truth();
  }
}

/** variable names and constants under node `id` */
function scan(trace: SymTrace, id: number): { vars: Set<string>; strs: Set<string>; nums: Set<number>; bitwise: boolean } {
  const out = { vars: new Set<string>(), strs: new Set<string>(), nums: new Set<number>(), bitwise: false };
  const seen = new Set<number>();
  const stack = [id];
  while (stack.length) {
    const n = stack.pop()!;
    if (seen.has(n)) continue;
    seen.add(n);
    const node = trace.nodes[n];
    if (!node) continue;
    const [op, , a, b, c] = node;
    if (op === SymOp.VAR) {
      const v = trace.vars[a];
      if (v) out.vars.add(v.name);
    } else if (op === SymOp.STR) {
      const s = trace.strs[toNumber(c)];
      if (s !== undefined) out.strs.add(s);
    } else if (op === SymOp.NUM) {
      const x = toNumber(c);
      if (Number.isFinite(x)) out.nums.add(x);
    } else {
      if (BITWISE.has(op)) out.bitwise = true;
      if (a) stack.push(a);
      if (b) stack.push(b);
    }
  }
  return out;
}

/** the operands of a comparison at the root of node `id`, below negations */
function rootOperands(nodes: SymTrace["nodes"], id: number): [number, number] | undefined {
  let node = nodes[id];
  while (node && node[0] === SymOp.LNOT) node = nodes[node[2]];
  if (!node) return undefined;
  const op = node[0];
  return op >= SymOp.LT && op <= SymOp.SNE ? [node[2], node[3]] : op === SymOp.STARTS || op === SymOp.ENDS || op === SymOp.INCLUDES ? [node[2], node[3]] : undefined;
}

export function search(p: SearchProblem): SearchResult {
  const t0 = performance.now();
  let evals = 0;
  const kinds = new Map(p.vars.map((v) => [v.name, v.kind]));
  let state = new Map<string, ModelValue>(p.vars.map((v) => [v.name, v.start]));
  const hamming = p.atoms.map((a) => scan(p.trace, a.node).bitwise);

  /** score of `values`, with an evaluator left over to read operands from */
  let lastBlocked: number | undefined;
  const score = (values: ReadonlyMap<string, ModelValue>): { s: Score; ev: Evaluator; first: number } | undefined => {
    if (evals >= p.maxEvals || performance.now() - t0 > p.maxMs) throw new Budget();
    evals++;
    const ev = new Evaluator(p.trace, (name) => values.get(name) ?? p.env(name), true);
    let violated = 0;
    let sum = 0;
    let first = -1;
    for (let i = 0; i < p.atoms.length; i++) {
      const a = p.atoms[i]!;
      const d = branchDistance(ev, p.trace.nodes, a.node, a.taken, hamming[i]);
      if (d === undefined || Number.isNaN(d)) {
        lastBlocked = ev.blocked ?? 0;
        return undefined;
      }
      if (d > 0) {
        violated++;
        sum += Math.log1p(d);
        if (first < 0) first = i;
      }
    }
    return { s: [violated, first < 0 ? 0 : p.atoms.length - first, sum], ev, first };
  };

  const done = (end: SearchEnd, extra: Partial<SearchResult> = {}): SearchResult => ({
    end, evals, ms: performance.now() - t0, ...extra,
  });

  let cur: ReturnType<typeof score>;
  try {
    cur = score(state);
  } catch {
    return done("budget");
  }
  if (!cur) return done("blocked", { blocked: lastBlocked });
  if (cur.s[0] === 0) return done("solved", { values: state, move: "start" });

  /** tries `name` = `value`; keeps it if the score improves */
  const tryValue = (name: string, value: ModelValue | undefined): boolean => {
    if (value === undefined) return false;
    if (typeof value === "number" && !Number.isFinite(value)) return false;
    if (typeof value === "string" && value.length > MAX_LEN) return false;
    const placed = p.project(name, value);
    if (placed === undefined || placed === state.get(name)) return false;
    const next = new Map(state);
    next.set(name, placed);
    const s = score(next);
    if (!s || !better(s.s, cur!.s)) return false;
    state = next;
    cur = s;
    return true;
  };

  /** input-to-state: constants and operand values of the first violated condition */
  const inputToState = (): boolean => {
    const atom = p.atoms[cur!.first]!;
    const { vars, strs, nums } = scan(p.trace, atom.node);
    const ops = rootOperands(p.trace.nodes, atom.node);
    if (ops) {
      for (const o of ops) {
        const v = cur!.ev.value(o);
        if (typeof v === "string") strs.add(v);
        else if (typeof v === "number") nums.add(v);
      }
    }
    for (const name of vars) {
      const kind = kinds.get(name);
      if (kind === undefined) continue;
      if (kind === SymKind.BOOL) {
        if (tryValue(name, !state.get(name))) return true;
      } else if (kind === SymKind.NUM) {
        for (const c of nums) for (const d of [0, 1, -1]) if (tryValue(name, c + d)) return true;
      } else if (kind === SymKind.STR) {
        const s = state.get(name) as string;
        for (const w of strs) {
          if (w === s) continue;
          const at = s.indexOf(w[0] ?? "");
          const spliced = [w, w + s, s + w, ...(at > 0 ? [s.slice(0, at) + w + s.slice(at + w.length)] : [])];
          for (const x of spliced) if (tryValue(name, x)) return true;
        }
      }
    }
    return false;
  };

  /** the first violated condition's operand difference as a function of one dimension */
  const linearFit = (): boolean => {
    const atom = p.atoms[cur!.first]!;
    const ops = rootOperands(p.trace.nodes, atom.node);
    if (!ops) return false;
    const diff = (ev: Evaluator) => {
      const l = num(ev.value(ops[0]));
      const r = num(ev.value(ops[1]));
      return l === undefined || r === undefined ? undefined : l - r;
    };
    const d0 = diff(cur!.ev);
    if (d0 === undefined) return false;
    for (const name of scan(p.trace, atom.node).vars) {
      const kind = kinds.get(name);
      const x = state.get(name);
      // a number, or a string by its length
      const at = kind === SymKind.NUM ? (x as number) : kind === SymKind.STR ? (x as string).length : undefined;
      if (at === undefined) continue;
      const with_ = (n: number): ModelValue =>
        kind === SymKind.NUM ? n : (x as string).length >= n ? (x as string).slice(0, Math.max(0, n)) : (x as string) + "a".repeat(n - (x as string).length);
      const probe = new Map(state);
      probe.set(name, with_(at + 1));
      if (evals >= p.maxEvals) throw new Budget();
      evals++;
      const ev = new Evaluator(p.trace, (n) => probe.get(n) ?? p.env(n), true);
      const d1 = diff(ev);
      if (d1 === undefined || d1 === d0) continue;
      const slope = d1 - d0;
      for (const goal of [0, -1, 1]) {
        let n = at + (goal - d0) / slope;
        if (kind === SymKind.STR || Number.isInteger(at)) n = Math.round(n);
        if (kind === SymKind.STR && (n < 0 || n > MAX_LEN)) continue;
        if (tryValue(name, with_(n))) return true;
      }
    }
    return false;
  };

  /** characters of the path's string constants, to insert anywhere */
  const alphabet = (() => {
    const chars = new Set<string>(["a", "0"]);
    for (const a of p.atoms) for (const w of scan(p.trace, a.node).strs) for (const ch of w.slice(0, 16)) chars.add(ch);
    return [...chars].slice(0, 24);
  })();

  /** a character or constant inserted, or a character deleted, anywhere in a string */
  const edits = (): boolean => {
    const atom = p.atoms[cur!.first]!;
    const { vars, strs } = scan(p.trace, atom.node);
    const words = [...strs].filter((w) => w.length > 1 && w.length <= 32).slice(0, 8);
    for (const name of vars) {
      if (kinds.get(name) !== SymKind.STR) continue;
      const s = state.get(name) as string;
      for (let i = 0; i <= Math.min(s.length, MAX_CHARS); i++) {
        if (i < s.length && tryValue(name, s.slice(0, i) + s.slice(i + 1))) return true;
        for (const w of [...alphabet, ...words]) if (tryValue(name, s.slice(0, i) + w + s.slice(i))) return true;
      }
    }
    return false;
  };

  /** one dimension, +-1 and then doubling steps while they help */
  const avm = (get: () => number, set: (n: number) => ModelValue | undefined, name: string): boolean => {
    for (const dir of [1, -1]) {
      if (!tryValue(name, set(get() + dir))) continue;
      for (let step = 2 * dir; ; step *= 2) if (!tryValue(name, set(get() + step))) break;
      return true;
    }
    return false;
  };

  const avmPass = (): boolean => {
    const atom = p.atoms[cur!.first]!;
    let moved = false;
    for (const name of scan(p.trace, atom.node).vars) {
      const kind = kinds.get(name);
      if (kind === SymKind.BOOL) moved = tryValue(name, !state.get(name)) || moved;
      else if (kind === SymKind.NUM) {
        moved = avm(() => state.get(name) as number, (n) => n, name) || moved;
        // bit flips, where the condition is computed bit by bit
        const x = state.get(name) as number;
        if (hamming[cur!.first] && (x | 0) === x) for (let bit = 0; bit < 31; bit++) moved = tryValue(name, (state.get(name) as number) ^ (1 << bit)) || moved;
      }
      else if (kind === SymKind.STR) {
        const str = () => state.get(name) as string;
        moved = avm(() => str().length, (n) => (n < 0 || n > MAX_LEN ? undefined : n <= str().length ? str().slice(0, n) : str() + "a".repeat(n - str().length)), name) || moved;
        for (let i = 0; i < Math.min(str().length, MAX_CHARS); i++) {
          const code = (c: number) => (c < 0 || c > 0xffff ? undefined : str().slice(0, i) + String.fromCharCode(c) + str().slice(i + 1));
          moved = avm(() => str().charCodeAt(i), code, name) || moved;
        }
      }
      if (cur!.s[0] === 0) return true;
    }
    return moved;
  };

  try {
    for (;;) {
      let move: SearchResult["move"];
      if (inputToState()) move = "i2s";
      else if (linearFit()) move = "linear";
      else if (edits()) move = "edit";
      else if (avmPass()) move = "avm";
      else return done("stalled");
      if (cur!.s[0] === 0) return done("solved", { values: state, move });
    }
  } catch (e) {
    if (e instanceof Budget) return done("budget");
    throw e;
  }
}
