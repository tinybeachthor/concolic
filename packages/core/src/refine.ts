// Gradual refinements: a cheap decision layer in front of the solver, after
// the refinement types of Flux (a base type plus a predicate from a small
// decidable fragment).
//
// Every input variable gets a refinement in a small abstract domain. A path
// atom the domain captures exactly is "precise"; any other is "?" and stays
// the solver's. The static side proves unsat when precise atoms contradict,
// picks witnesses for variables no "?" atom mentions, and drops precise
// atoms the others entail. relate.ts finds contradictions between "?" atoms
// without knowing what their terms compute; absint.ts evaluates those terms
// over abstract values, which refutes some "?" atoms, shows others to follow
// from the precise ones, and learns what each implies about its variables.
// refineSolve() then loops between guessing candidates, solving the "?" part
// alone and checking the solver's model against what was withheld; the full
// query is the last resort.
//
// The soundness rule: unsat only from a subset of the constraints, sat only
// from a model checked against all of them. Whatever the domain does not
// capture exactly goes to the solver.
import { AbsEval, literalStr, member, Narrow, normNum, containsNum, meetAbs, sameAbs, HEAD, type Abs, type Part } from "./absint.ts";
import { ALL_CHARS, has, intersect, single, subtract, unite, type Ranges } from "./charset.ts";
import { Evaluator, exact, type Value } from "./evaluate.ts";
import { relate, type Bounds } from "./relate.ts";
import { reachable, search, type ProblemDump, type SearchResult } from "./search.ts";
import { appendFileSync } from "node:fs";
import type { ModelValue } from "./solver.ts";
import { smtVarName, SymKind, SymOp, toNumber, type SmtTranslator, type SymNumber } from "./sym.ts";

// ---- atoms -----------------------------------------------------------------

export type NumOp = "<" | "<=" | ">" | ">=" | "=" | "!=";
export type StrOp = "eq" | "ne" | "prefix" | "notPrefix" | "suffix" | "notSuffix" | "contains" | "notContains";

/** a constraint on one variable that its refinement captures exactly */
export type Atom =
  | { kind: "num"; v: string; op: NumOp; c: number }
  /** on a string variable's length */
  | { kind: "len"; v: string; op: NumOp; c: number }
  | { kind: "bool"; v: string; val: boolean }
  | { kind: "str"; v: string; op: StrOp; s: string };

/** past this, offsets are left to the solver */
const MAX_CONST = 2 ** 50;

const FLIP: Record<NumOp, NumOp> = { "<": ">", "<=": ">=", ">": "<", ">=": "<=", "=": "=", "!=": "!=" };
const NEGATE: Record<NumOp, NumOp> = { "<": ">=", "<=": ">", ">": "<=", ">=": "<", "=": "!=", "!=": "=" };
const COMPARE: Record<number, NumOp> = { [SymOp.LT]: "<", [SymOp.LE]: "<=", [SymOp.GT]: ">", [SymOp.GE]: ">=" };

/** sign * variable + off, where the variable is a number or a string's length */
type Linear = { v: string; len: boolean; sign: 1 | -1; off: number };

const memos = new WeakMap<SmtTranslator, Map<string, Atom | null>>();

/**
 * The atom branch `node` going `taken` is, or null ("?"). Follows what
 * SmtTranslator.branch() emits; bit-vector queries are all "?".
 */
export function classify(tr: SmtTranslator, node: number, taken: boolean): Atom | null {
  if (tr.numberSort === "BV") return null;
  let memo = memos.get(tr);
  if (!memo) memos.set(tr, (memo = new Map()));
  const key = `${node}${taken ? "+" : "-"}`;
  let a = memo.get(key);
  if (a === undefined) memo.set(key, (a = classifyNode(tr, node, taken)));
  return a;
}

function classifyNode(tr: SmtTranslator, id: number, taken: boolean): Atom | null {
  const nodes = tr.trace.nodes;
  let n = nodes[id];
  while (n && n[0] === SymOp.LNOT) {
    id = n[2];
    n = nodes[id];
    taken = !taken;
  }
  if (!n) return null;
  const [op, , a, b] = n;

  const numCmp = (x: number, y: number, cmp: NumOp): Atom | null => {
    let lin = linear(tr, x);
    let k = constNum(tr, y);
    if (!lin || k === undefined) {
      lin = linear(tr, y);
      k = constNum(tr, x);
      cmp = FLIP[cmp];
    }
    if (!lin || k === undefined) return null;
    return linearAtom(lin, cmp, k);
  };

  if (op === SymOp.VAR) {
    const v = tr.trace.vars[a];
    if (!v) return null;
    if (v.kind === SymKind.BOOL) return { kind: "bool", v: v.name, val: taken };
    if (v.kind === SymKind.STR) return { kind: "str", v: v.name, op: taken ? "ne" : "eq", s: "" };
    return { kind: "num", v: v.name, op: taken ? "!=" : "=", c: 0 };
  }
  const cmp = COMPARE[op];
  if (cmp) return numCmp(a, b, taken ? cmp : NEGATE[cmp]);
  if (op === SymOp.EQ || op === SymOp.NE || op === SymOp.SEQ || op === SymOp.SNE) {
    const want = op === SymOp.NE || op === SymOp.SNE ? !taken : taken;
    for (const [x, y] of [[a, b], [b, a]] as const) {
      const sv = varOf(tr, x, SymKind.STR);
      const sc = constStr(tr, y);
      if (sv !== undefined && sc !== undefined) return { kind: "str", v: sv, op: want ? "eq" : "ne", s: sc };
      const bv = varOf(tr, x, SymKind.BOOL);
      const yn = nodes[y];
      if (bv !== undefined && yn && yn[0] === SymOp.BOOL) {
        const c = !!toNumber(yn[4]);
        return { kind: "bool", v: bv, val: want ? c : !c };
      }
    }
    return numCmp(a, b, want ? "=" : "!=");
  }
  if (op === SymOp.STARTS || op === SymOp.ENDS || op === SymOp.INCLUDES) {
    const v = varOf(tr, a, SymKind.STR);
    const s = constStr(tr, b);
    if (v === undefined || s === undefined) return null;
    const which: StrOp =
      op === SymOp.STARTS ? (taken ? "prefix" : "notPrefix")
      : op === SymOp.ENDS ? (taken ? "suffix" : "notSuffix")
      : taken ? "contains" : "notContains";
    return { kind: "str", v, op: which, s };
  }
  // a number used as a condition: nonzero
  const lin = linear(tr, id);
  return lin ? linearAtom(lin, taken ? "!=" : "=", 0) : null;
}

function linearAtom(lin: Linear, cmp: NumOp, k: number): Atom | null {
  // sign * x + off  cmp  k
  const r = k - lin.off;
  if (!exact(r, k, "-", lin.off)) return null;
  const c = lin.sign === 1 ? r : r === 0 ? 0 : -r;
  if (Math.abs(c) > MAX_CONST) return null;
  return { kind: lin.len ? "len" : "num", v: lin.v, op: lin.sign === 1 ? cmp : FLIP[cmp], c };
}

function varOf(tr: SmtTranslator, id: number, kind: number): string | undefined {
  const n = tr.trace.nodes[id];
  if (!n || n[0] !== SymOp.VAR) return undefined;
  const v = tr.trace.vars[n[2]];
  return v?.kind === kind ? v.name : undefined;
}

function constStr(tr: SmtTranslator, id: number): string | undefined {
  const n = tr.trace.nodes[id];
  return n && n[0] === SymOp.STR ? tr.trace.strs?.[toNumber(n[4] as SymNumber)] : undefined;
}

function constNum(tr: SmtTranslator, id: number): number | undefined {
  let n = tr.trace.nodes[id];
  let sign = 1;
  while (n && n[0] === SymOp.NEG) {
    sign = -sign;
    n = tr.trace.nodes[n[2]];
  }
  if (!n || n[0] !== SymOp.NUM) return undefined;
  const v = sign * toNumber(n[4]);
  return Number.isFinite(v) ? (v === 0 ? 0 : v) : undefined;
}

/** `id` as ±variable + constant (iterative: counters build long chains) */
function linear(tr: SmtTranslator, id: number): Linear | undefined {
  let sign: 1 | -1 = 1;
  let off = 0;
  const add = (k: number) => {
    const r = off + k;
    if (!exact(r, off, "+", k)) return false;
    off = r;
    return true;
  };
  for (;;) {
    const n = tr.trace.nodes[id];
    if (!n) return undefined;
    const [op, kind, a, b] = n;
    switch (op) {
      case SymOp.VAR: {
        const v = tr.trace.vars[a];
        return v?.kind === SymKind.NUM ? { v: v.name, len: false, sign, off } : undefined;
      }
      case SymOp.STRLEN: {
        const v = varOf(tr, a, SymKind.STR);
        return v === undefined ? undefined : { v, len: true, sign, off };
      }
      case SymOp.TONUM:
        id = a;
        break;
      case SymOp.FLOOR:
      case SymOp.CEIL:
      case SymOp.TRUNC:
        // the identity on integers only
        if (tr.term(a).sort !== "Int") return undefined;
        id = a;
        break;
      case SymOp.NEG:
        sign = sign === 1 ? -1 : 1;
        id = a;
        break;
      case SymOp.ADD:
      case SymOp.SUB: {
        if (kind === SymKind.STR) return undefined; // concatenation
        const right = constNum(tr, b);
        const left = right === undefined ? constNum(tr, a) : undefined;
        if (right !== undefined) {
          if (!add(sign * (op === SymOp.ADD ? right : -right))) return undefined;
          id = a;
        } else if (left !== undefined) {
          if (!add(sign * left)) return undefined;
          if (op === SymOp.SUB) sign = sign === 1 ? -1 : 1;
          id = b;
        } else return undefined;
        break;
      }
      default:
        return undefined;
    }
  }
}

// ---- domains ---------------------------------------------------------------

/**
 * what holds for a variable in every query: its type, and assumptions about it
 * (see Session #domain)
 */
export interface Domain {
  lo?: number;
  hi?: number;
  oneOf?: ModelValue[];
  /** facts every value satisfies */
  atoms?: Atom[];
  /** SMT assertions of the declared type, for the solver */
  smt?: string[];
  /** the type says more than lo, hi, oneOf and atoms: values cannot be picked here */
  opaque?: boolean;
}

export interface NumRef {
  kind: "num";
  /** integers: bounds are kept closed */
  int: boolean;
  lo: number;
  hi: number;
  loStrict: boolean;
  hiStrict: boolean;
  ne: Set<number>;
  oneOf?: number[];
}

export interface BoolRef {
  kind: "bool";
  val?: boolean;
}

export interface StrRef {
  kind: "str";
  len: NumRef;
  eq?: string;
  ne: Set<string>;
  /** the longest required prefix and suffix ("" if none) */
  prefix: string;
  suffix: string;
  contains: string[];
  notPrefix: string[];
  notSuffix: string[];
  notContains: string[];
  oneOf?: string[];
}

export type Ref = NumRef | BoolRef | StrRef;

function numRef(int: boolean, lo = -Infinity, hi = Infinity): NumRef {
  return { kind: "num", int, lo, hi, loStrict: false, hiStrict: false, ne: new Set() };
}

export function createRef(kind: number, int: boolean, domain: Domain = {}): Ref {
  const r = baseRef(kind, int, domain);
  for (const a of domain.atoms ?? []) {
    // facts that contradict each other are the solver's to report
    if (!meet(r, a)) return baseRef(kind, int, domain);
  }
  return r;
}

function baseRef(kind: number, int: boolean, domain: Domain): Ref {
  if (kind === SymKind.BOOL) return { kind: "bool" };
  if (kind === SymKind.STR) {
    const oneOf = domain.oneOf as string[] | undefined;
    return {
      kind: "str", len: numRef(true, 0), ne: new Set(), prefix: "", suffix: "",
      contains: [], notPrefix: [], notSuffix: [], notContains: [], ...(oneOf ? { oneOf } : {}),
    };
  }
  const r = numRef(int, domain.lo, domain.hi);
  if (domain.oneOf) r.oneOf = domain.oneOf as number[];
  return r;
}

/** narrows `r` by x `op` c; false if nothing is left */
function meetNum(r: NumRef, op: NumOp, c: number): boolean {
  const lower = (v: number, strict: boolean) => {
    if (v > r.lo || (v === r.lo && strict)) [r.lo, r.loStrict] = [v, strict];
  };
  const upper = (v: number, strict: boolean) => {
    if (v < r.hi || (v === r.hi && strict)) [r.hi, r.hiStrict] = [v, strict];
  };
  switch (op) {
    case ">": r.int ? lower(Math.floor(c) + 1, false) : lower(c, true); break;
    case ">=": lower(r.int ? Math.ceil(c) : c, false); break;
    case "<": r.int ? upper(Math.ceil(c) - 1, false) : upper(c, true); break;
    case "<=": upper(r.int ? Math.floor(c) : c, false); break;
    case "=":
      if (r.int && !Number.isInteger(c)) return false;
      lower(c, false);
      upper(c, false);
      break;
    case "!=":
      if (!r.int || Number.isInteger(c)) r.ne.add(c);
      break;
  }
  return inhabited(r);
}

/** false only if no number satisfies `r` */
function inhabited(r: NumRef): boolean {
  if (r.lo > r.hi) return false;
  if (r.lo === r.hi && (r.loStrict || r.hiStrict || r.ne.has(r.lo))) return false;
  if (r.int && r.hi - r.lo < r.ne.size) {
    let free = false;
    for (let x = r.lo; x <= r.hi && !free; x++) free = !r.ne.has(x);
    if (!free) return false;
  }
  return !r.oneOf || r.oneOf.some((x) => satisfiesNum(r, x));
}

function satisfiesNum(r: NumRef, x: number): boolean {
  return (
    Number.isFinite(x) &&
    (!r.int || Number.isInteger(x)) &&
    (r.loStrict ? x > r.lo : x >= r.lo) &&
    (r.hiStrict ? x < r.hi : x <= r.hi) &&
    !r.ne.has(x) &&
    (!r.oneOf || r.oneOf.includes(x))
  );
}

function satisfiesStr(r: StrRef, s: string): boolean {
  return (
    satisfiesNum(r.len, s.length) &&
    (r.eq === undefined || s === r.eq) &&
    !r.ne.has(s) &&
    s.startsWith(r.prefix) &&
    s.endsWith(r.suffix) &&
    r.contains.every((t) => s.includes(t)) &&
    !r.notPrefix.some((t) => s.startsWith(t)) &&
    !r.notSuffix.some((t) => s.endsWith(t)) &&
    !r.notContains.some((t) => s.includes(t)) &&
    (!r.oneOf || r.oneOf.includes(s))
  );
}

/**
 * False only for contradictions that are certain: an empty length range, a
 * required part longer than the string may be, or one the facts rule out.
 * Anything subtler is left to the solver.
 */
function inhabitedStr(r: StrRef): boolean {
  if (!inhabited(r.len)) return false;
  if (r.len.hi === 0) {
    if (r.eq !== undefined && r.eq !== "") return false;
    r.eq = "";
  }
  const required = [r.prefix, r.suffix, ...r.contains];
  if (required.some((t) => t.length > r.len.hi)) return false;
  if (r.eq !== undefined) return satisfiesStr(r, r.eq);
  if (r.notPrefix.some((t) => r.prefix.startsWith(t))) return false;
  if (r.notSuffix.some((t) => r.suffix.endsWith(t))) return false;
  if (r.notContains.some((t) => required.some((x) => x.includes(t)))) return false;
  return !r.oneOf || r.oneOf.some((s) => satisfiesStr(r, s));
}

/** narrows `r` by `atom`; false if nothing is left (`r` is then spent) */
export function meet(r: Ref, atom: Atom): boolean {
  if (atom.kind === "num") return r.kind === "num" && meetNum(r, atom.op, atom.c);
  if (atom.kind === "bool") {
    if (r.kind !== "bool" || (r.val !== undefined && r.val !== atom.val)) return false;
    r.val = atom.val;
    return true;
  }
  if (r.kind !== "str") return false;
  if (atom.kind === "len") return meetNum(r.len, atom.op, atom.c) && inhabitedStr(r);
  const s = atom.s;
  switch (atom.op) {
    case "eq":
      if (r.eq !== undefined && r.eq !== s) return false;
      r.eq = s;
      break;
    case "ne": r.ne.add(s); break;
    case "prefix":
      if (s.startsWith(r.prefix)) r.prefix = s;
      else if (!r.prefix.startsWith(s)) return false;
      break;
    case "suffix":
      if (s.endsWith(r.suffix)) r.suffix = s;
      else if (!r.suffix.endsWith(s)) return false;
      break;
    case "contains": r.contains.push(s); break;
    case "notPrefix": r.notPrefix.push(s); break;
    case "notSuffix": r.notSuffix.push(s); break;
    case "notContains": r.notContains.push(s); break;
  }
  return inhabitedStr(r);
}

export function satisfies(r: Ref, v: ModelValue): boolean {
  if (r.kind === "num") return typeof v === "number" && satisfiesNum(r, v);
  if (r.kind === "bool") return typeof v === "boolean" && (r.val === undefined || v === r.val);
  return typeof v === "string" && satisfiesStr(r, v);
}

// ---- witnesses -------------------------------------------------------------

/** longest witness string (the solver's largest tier) */
const MAX_WITNESS_LEN = 256;

/**
 * A value satisfying `r`, as close to `prefer` (the run's value) as is cheap
 * to find, within the solver's size limits (|numbers| <= bound); undefined if
 * none was found, which says nothing about whether one exists.
 */
export function witness(r: Ref, prefer: ModelValue | undefined, bound: number): ModelValue | undefined {
  if (r.kind === "bool") return r.val ?? (typeof prefer === "boolean" ? prefer : false);
  if (r.kind === "num") return numWitness(r, typeof prefer === "number" ? prefer : 0, bound);
  return strWitness(r, typeof prefer === "string" ? prefer : undefined);
}

function numWitness(r: NumRef, prefer: number, bound: number): number | undefined {
  const ok = (x: number) => Math.abs(x) <= bound && satisfiesNum(r, x);
  if (ok(prefer)) return prefer;
  if (r.oneOf) return r.oneOf.find(ok);
  const lo = Math.max(r.lo, -bound);
  const hi = Math.min(r.hi, bound);
  if (lo > hi) return undefined;
  const t = Math.min(Math.max(Number.isFinite(prefer) ? prefer : 0, lo), hi);
  if (r.int) {
    const from = Math.round(t);
    for (let d = 0; d <= r.ne.size + 1; d++) {
      if (ok(from + d)) return from + d;
      if (ok(from - d)) return from - d;
    }
    return undefined;
  }
  const candidates = [t, t + 1, t - 1, t + 0.5, t - 0.5, (lo + hi) / 2];
  for (let k = 1, step = (hi - lo) / 2; k <= 20; k++, step /= 2) candidates.push(lo + step, hi - step);
  return candidates.find(ok);
}

function strWitness(r: StrRef, prefer: string | undefined): string | undefined {
  const ok = (s: string) => s.length <= MAX_WITNESS_LEN && satisfiesStr(r, s);
  if (prefer !== undefined && ok(prefer)) return prefer;
  if (r.eq !== undefined) return ok(r.eq) ? r.eq : undefined;
  if (r.oneOf) return r.oneOf.find(ok);
  const lo = r.len.lo;
  if (lo > MAX_WITNESS_LEN) return undefined;
  const parts = r.contains.filter((t) => !r.prefix.includes(t) && !r.suffix.includes(t));
  const middle = parts.join("");
  // printable characters, so one of them avoids the excluded strings
  for (const pad of ["a", "b", "0", "z", " ", "-"]) {
    const fill = (head: string, tail: string, n: number) => head + pad.repeat(Math.max(0, n - head.length - tail.length)) + tail;
    const candidates = [
      fill(r.prefix + middle, r.suffix, lo),
      fill(r.prefix + middle, r.suffix, lo + 1),
      fill(r.prefix, r.suffix, lo),
      fill(r.prefix.endsWith(r.suffix) ? r.prefix : r.suffix.startsWith(r.prefix) ? r.suffix : r.prefix + r.suffix, "", lo),
    ];
    if (prefer !== undefined) {
      // the run's value, adjusted: padded, cut, or with the required parts
      candidates.unshift(
        fill(prefer, "", lo),
        prefer.slice(0, Math.max(lo, Math.min(prefer.length, r.len.hi))),
        r.prefix + prefer,
        prefer + r.suffix,
        prefer + middle,
      );
    }
    const found = candidates.find(ok);
    if (found !== undefined) return found;
  }
  return undefined;
}

// ---- abstract values ---------------------------------------------------------

/** the values of `r` as absint.ts sees them (integers only); a superset */
export function abstractOf(r: Ref): Abs {
  if (r.kind === "bool") return { k: "bool", v: r.val };
  if (r.kind === "num") {
    let { lo, hi } = r;
    while (lo <= hi && r.ne.has(lo)) lo++;
    while (hi >= lo && r.ne.has(hi)) hi--;
    const set = r.oneOf && unite(...r.oneOf.filter((x) => satisfiesNum(r, x)).map((x) => single(x)), []);
    const n = normNum({ lo, hi, mod: 1, rem: 0, ...(set ? { set } : {}) });
    // an empty refinement never reaches here; say nothing if it does
    return { k: "num", n: n ?? { lo: -Infinity, hi: Infinity, mod: 1, rem: 0 } };
  }
  if (r.eq !== undefined) return { k: "str", s: literalStr(r.eq) };
  if (r.oneOf) {
    const values = r.oneOf.filter((s) => satisfiesStr(r, s));
    const parts = values.map((s) => literalStr(s)[0]);
    const lengths = values.map((s) => s.length);
    const head: Ranges[] = [];
    for (let i = 0; i < Math.min(HEAD, ...(lengths.length ? [Math.max(...lengths)] : [0])); i++) {
      head.push(unite(...values.filter((s) => s.length > i).map((s) => single(s.charCodeAt(i))), []));
    }
    const chars = unite(...parts.flatMap((p) => (p ? [p.chars] : [])), []);
    return { k: "str", s: [{ lo: Math.min(...lengths, Infinity), hi: Math.max(...lengths, 0), chars, head }] };
  }
  const required = [r.prefix, r.suffix, ...r.contains];
  let lo = Math.max(r.len.lo, ...required.map((t) => t.length));
  const hi = r.len.hi;
  while (r.len.ne.has(lo) || (lo === 0 && r.ne.has(""))) lo++;
  let chars = ALL_CHARS;
  for (const t of r.notContains) if (t.length === 1) chars = subtract(chars, single(t.charCodeAt(0)));
  const head: Ranges[] = [];
  for (let i = 0; i < Math.min(r.prefix.length, HEAD); i++) head.push(intersect(chars, single(r.prefix.charCodeAt(i))));
  // a suffix sits at known positions only when the length is known
  if (lo === hi && hi <= HEAD) {
    for (let j = 0; j < r.suffix.length; j++) {
      const at = hi - r.suffix.length + j;
      while (head.length <= at) head.push(chars);
      head[at] = intersect(head[at]!, single(r.suffix.charCodeAt(j)));
    }
  }
  return { k: "str", s: [{ lo, hi, chars, head }] };
}

/** characters tried first when a position must change */
const FRIENDLY = [..."a0b1 -_.;="].map((c) => c.charCodeAt(0));

function someChar(set: Ranges): number | undefined {
  const friendly = FRIENDLY.find((c) => has(set, c));
  if (friendly !== undefined) return friendly;
  const printable = intersect(set, [[33, 126]]);
  const c = (printable[0] ?? set[0])?.[0];
  return c !== undefined && c <= 0xffff ? c : undefined;
}

/**
 * A value inside both the refinement and the implied abstract value, near
 * `prefer`; undefined if none was found.
 */
export function impliedWitness(r: Ref | undefined, a: Abs, prefer: ModelValue | undefined, bound: number): ModelValue | undefined {
  const ok = (v: ModelValue) => member(a, v) && (!r || satisfies(r, v));
  if (a.k === "bool") {
    const v = a.v ?? (typeof prefer === "boolean" ? prefer : false);
    return ok(v) ? v : undefined;
  }
  if (a.k === "num") {
    const n = a.n;
    const lo = Math.max(n.lo, -bound);
    const hi = Math.min(n.hi, bound);
    if (lo > hi) return undefined;
    const clamp = (x: number) => Math.min(Math.max(x, lo), hi);
    const p = clamp(typeof prefer === "number" && Number.isInteger(prefer) ? prefer : 0);
    const starts = [p, ...(n.set ?? []).flatMap(([x, y]) => [Math.min(Math.max(p, x), y)])];
    const step = Math.max(n.mod, 1);
    for (const s of starts) {
      const from = step > 1 ? s + ((((n.rem - s) % step) + step) % step) : s;
      for (let k = 0; k <= 16; k++) {
        for (const x of [from + k * step, from - k * step]) {
          if (Math.abs(x) <= bound && containsNum(n, x) && ok(x)) return x;
        }
      }
    }
    return undefined;
  }
  const p: Part = a.s[0] ?? { lo: 0, hi: 0, chars: [], head: [] };
  if (p.lo > MAX_WITNESS_LEN) return undefined;
  const run = typeof prefer === "string" ? prefer : "";
  if (typeof prefer === "string" && ok(prefer)) return prefer;
  const bases = [run];
  const own = r?.kind === "str" ? strWitness(r, run) : undefined;
  if (own !== undefined) bases.push(own);
  for (const base of bases) {
    for (const length of new Set([Math.min(Math.max(base.length, p.lo), p.hi), p.lo, p.lo + 1])) {
      if (length > p.hi || length > MAX_WITNESS_LEN) continue;
      let s = "";
      for (let i = 0; i < length; i++) {
        const set = p.head[i] ?? p.chars;
        const c = i < base.length && has(set, base.charCodeAt(i)) ? base.charCodeAt(i) : someChar(set);
        if (c === undefined) break;
        s += String.fromCharCode(c);
      }
      if (s.length === length && ok(s)) return s;
    }
  }
  return undefined;
}

const intLiteral = (n: number) => (n < 0 ? `(- ${-n})` : `${n}`);

/** the ranges narrowing found, tighter than the domains, as assertions */
function hintsFor(q: RefineQuery, implied: Implied, vars: ReadonlySet<string>): Hint[] {
  const out: Hint[] = [];
  for (const name of vars) {
    const from = implied.sources.get(name);
    const a = implied.values.get(name);
    const v = q.vars.get(name);
    if (!from?.size || !a || !v || a.k === "bool") continue;
    const kind = a.k === "num" ? "num" : "len";
    const { lo, hi } = a.k === "num" ? a.n : (a.s[0] ?? { lo: 0, hi: 0 });
    const term = kind === "num" ? smtVarName(name) : `(str.len ${smtVarName(name)})`;
    const add = (text: string, from_: number, to: number) => out.push({ text, name, kind, lo: from_, hi: to, from: [...from] });
    const [min, max] = kind === "num" ? [v.domain?.lo ?? -Infinity, v.domain?.hi ?? Infinity] : [0, Infinity];
    if (lo > min && Math.abs(lo) <= MAX_CONST) add(`(<= ${intLiteral(lo)} ${term})`, lo, Infinity);
    if (hi < max && Math.abs(hi) <= MAX_CONST) add(`(<= ${term} ${intLiteral(hi)})`, -Infinity, hi);
  }
  return out;
}

/** rounds of narrowing, and the time after which no further round starts */
const NARROW_ROUNDS = 3;
const NARROW_MS = 2;

/** what each variable must be, given the precise facts and the "?" atoms */
export interface Implied {
  values: Map<string, Abs>;
  /** per narrowed variable, the constraint texts that narrowed it */
  sources: Map<string, Set<string>>;
}

/**
 * Narrows `values` (the refinements) by what the "?" atoms imply, and by the
 * ranges `bounds` derived from `boundSources`. False: they contradict.
 */
function propagate(
  q: RefineQuery,
  atoms: readonly PathAtom[],
  values: Map<string, Abs>,
  facts: (name: string) => readonly string[],
  bounds?: { map: ReadonlyMap<string, Bounds>; sources: readonly string[] },
): Implied | false {
  const sources = new Map<string, Set<string>>();
  const sourcesOf = (name: string) => {
    let s = sources.get(name);
    if (!s) sources.set(name, (s = new Set()));
    return s;
  };
  for (const [name, { lo, hi }] of bounds?.map ?? []) {
    const old = values.get(name);
    if (!old) continue;
    const range: Abs =
      old.k === "str"
        ? { k: "str", s: [{ lo: Math.max(lo, 0), hi, chars: ALL_CHARS, head: [] }] }
        : { k: "num", n: { lo, hi, mod: 1, rem: 0 } };
    const next = meetAbs(old, range);
    if (!next) return false;
    if (sameAbs(old, next)) continue;
    values.set(name, next);
    for (const c of bounds!.sources) sourcesOf(name).add(c);
  }
  const narrow = new Narrow(q.tr.trace, values);
  // per variable, what facts about characters of terms over it rest on: what
  // narrows the variable later may follow from those
  const noting = new Map<string, Set<string>>();
  const started = performance.now();
  for (let round = 0; round < NARROW_ROUNDS; round++) {
    let changed = false;
    for (const a of atoms) {
      if (!narrow.assume(a.node, a.taken)) return false;
      if (narrow.noted) {
        // of one variable only the condition is kept, as the rest of what is
        // known about it is listed wherever it is used (copying it here for
        // every character a path reads takes quadratic time)
        const reasons = [a.c];
        if (a.vars.size > 1) for (const v of a.vars) reasons.push(...facts(v), ...(sources.get(v) ?? []), ...(noting.get(v) ?? []));
        for (const v of a.vars) {
          let s = noting.get(v);
          if (!s) noting.set(v, (s = new Set()));
          for (const c of reasons) s.add(c);
        }
      }
      if (!narrow.touched.size) continue;
      changed = true;
      // the atom, and whatever was known about the variables it relates
      const from = [a.c];
      for (const v of a.vars) from.push(...facts(v), ...(sources.get(v) ?? []), ...(noting.get(v) ?? []));
      for (const name of narrow.touched) {
        const s = sourcesOf(name);
        for (const c of from) s.add(c);
      }
    }
    if (!changed || performance.now() - started > NARROW_MS) break;
    narrow.refresh();
  }
  return { values, sources };
}

// ---- minimization ----------------------------------------------------------

/**
 * Indices of a subset of `atoms` (all on one variable, jointly satisfiable)
 * that entails the rest.
 */
export function minimize(atoms: readonly Atom[]): number[] {
  const eq = atoms.findIndex((a) => (a.kind === "str" ? a.op === "eq" : a.kind === "num" && a.op === "="));
  if (eq >= 0) return [eq];
  const bool = atoms.findIndex((a) => a.kind === "bool");
  if (bool >= 0) return [bool];
  const kept = new Set<number>();
  const strs = atoms.flatMap((a, i) => (a.kind === "str" ? [{ ...a, i }] : []));
  const longest = (op: StrOp) => {
    let best: (typeof strs)[number] | undefined;
    for (const a of strs) if (a.op === op && (!best || a.s.length > best.s.length)) best = a;
    return best;
  };
  const prefix = longest("prefix");
  const suffix = longest("suffix");
  const parts: string[] = [];
  for (const p of [prefix, suffix]) {
    if (!p) continue;
    kept.add(p.i);
    parts.push(p.s);
  }
  // longest first, so shorter parts are found inside longer ones
  for (const a of strs.filter((x) => x.op === "contains").sort((x, y) => y.s.length - x.s.length)) {
    if (parts.some((p) => p.includes(a.s))) continue;
    kept.add(a.i);
    parts.push(a.s);
  }
  const seen = new Set<string>();
  for (const a of strs) {
    if (a.op === "prefix" || a.op === "suffix" || a.op === "contains") continue;
    const k = `${a.op} ${a.s}`;
    if (!seen.has(k)) kept.add(a.i);
    seen.add(k);
  }
  // numeric bounds (a number's, or a string's length): the tightest of each
  // side, and the exclusions inside them
  const nums = atoms.flatMap((a, i) => (a.kind === "num" || a.kind === "len" ? [{ ...a, i }] : []));
  if (nums.length) {
    const lenEq = nums.find((a) => a.op === "=");
    if (lenEq) kept.add(lenEq.i);
    else {
      let lo: (typeof nums)[number] | undefined;
      let hi: (typeof nums)[number] | undefined;
      // [value, strictness] of a bound; integer bounds (lengths) are closed
      const int = nums[0]!.kind === "len";
      const key = (a: (typeof nums)[number], low: boolean): [number, number] => {
        const strict = a.op === ">" || a.op === "<";
        if (!int) return [a.c, strict ? 1 : 0];
        if (low) return [a.op === ">" ? Math.floor(a.c) + 1 : Math.ceil(a.c), 0];
        return [a.op === "<" ? Math.ceil(a.c) - 1 : Math.floor(a.c), 0];
      };
      for (const a of nums) {
        if (a.op === ">" || a.op === ">=") {
          const [v, s] = key(a, true);
          const [w, t] = lo ? key(lo, true) : [-Infinity, 0];
          if (v > w || (v === w && s > t)) lo = a;
        } else if (a.op === "<" || a.op === "<=") {
          const [v, s] = key(a, false);
          const [w, t] = hi ? key(hi, false) : [Infinity, 0];
          if (v < w || (v === w && s > t)) hi = a;
        }
      }
      // a length bound the required parts already imply
      const implied = Math.max(0, ...parts.map((p) => p.length));
      if (lo && !(int && key(lo, true)[0] <= implied)) kept.add(lo.i);
      if (hi) kept.add(hi.i);
      const excluded = new Set<number>();
      for (const a of nums) {
        if (a.op !== "!=" || excluded.has(a.c)) continue;
        excluded.add(a.c);
        const inside = (b: typeof lo) =>
          !b || (b.op === ">" ? a.c > b.c : b.op === ">=" ? a.c >= b.c : b.op === "<" ? a.c < b.c : a.c <= b.c);
        if (inside(lo) && inside(hi)) kept.add(a.i);
      }
    }
  }
  // never drop every atom: the variable must stay in the query
  if (!kept.size && atoms.length) kept.add(0);
  return [...kept].sort((a, b) => a - b);
}

// ---- the solving loop ------------------------------------------------------

/** a path constraint of the query: its SMT text and the branch it came from */
export interface PathAtom {
  c: string;
  node: number;
  taken: boolean;
  vars: ReadonlySet<string>;
}

/** an equality pinning a variable to a value (concretization) */
export interface Pin {
  c: string;
  name: string;
  value: ModelValue;
}

export interface RefineVar {
  name: string;
  kind: number;
  /** the run's value */
  concrete: ModelValue | undefined;
  domain?: Domain;
  /** largest magnitude the solver would give a number */
  bound: number;
}

export interface RefineQuery {
  tr: SmtTranslator;
  atoms: PathAtom[];
  pins: Pin[];
  /** variables of constraints this pass cannot read (assumptions) */
  opaque: ReadonlySet<string>;
  vars: ReadonlyMap<string, RefineVar>;
  /** resume queries: drop entailed atoms and solve, nothing else */
  minimizeOnly: boolean;
}

/**
 * A range every model of the selected constraints keeps a variable in: it
 * adds nothing to the query, but spares a bounded encoding the other values.
 */
export interface Hint {
  /** an SMT assertion on one variable's value, or its length */
  text: string;
  name: string;
  /** "len": a string's length */
  kind: "num" | "len";
  lo: number;
  hi: number;
  /** the query's constraints it follows from (with the domains) */
  from: string[];
}

/** what the solver is asked: constraint texts and the variables they use */
export interface Selection {
  constraints: string[];
  vars: Set<string>;
  narrowed?: Hint[];
}

export type QueryResult = {
  fresh: Map<string, ModelValue> | "unsat" | "scope" | "unknown" | "error";
  resume?: Map<string, ModelValue>;
};

export type Stage = "refine" | "relate" | "abstract" | "guess" | "lazy" | "repair" | "fallback" | "search";

/**
 * Where the pass spends its own time (a query's stage says where it ended, a
 * phase what ran): refine is the atoms' domains and what the solver is sent,
 * fallback the full query's hints and selection.
 */
export type Phase = "refine" | "relate" | "abstract" | "guess" | "lazy" | "fallback" | "search";

export const PHASES: readonly Phase[] = ["refine", "relate", "abstract", "guess", "lazy", "fallback", "search"];

export interface RefineOutcome {
  result: QueryResult;
  /** the unsat holds without the pins: no attempt without them can differ */
  proof: boolean;
  stage: Stage;
  /** time spent here, solver calls excluded */
  ms: number;
  /** the same by phase (they add up to ms) */
  phaseMs: Record<Phase, number>;
  /** solver calls of the lazy stage */
  rounds: number;
  /** which kind of candidate the guess stage found */
  candidate?: "witness" | "implied" | "cached" | "seed";
  /** "?" atoms dropped because the precise ones entail them */
  entailed: number;
  precise: number;
  /** the root op of each "?" atom */
  unknownOps: number[];
  dropped: number;
  staticVars: number;
  witnessFailed: number;
  /** precise atoms never sent to the solver */
  withheld: number;
  /** ops that left a candidate check undecided */
  inconclusive: number[];
  /** path constraints in the largest query sent (0: none) */
  sent: number;
  /** what the branch-distance search did after the solver gave up */
  search?: SearchResult;
}

export interface RefineOptions {
  /** lazy solver rounds before the full query (0: no lazy stage) */
  rounds: number;
  /** recent solver models to try as candidates, newest last */
  models: readonly ReadonlyMap<string, ModelValue>[];
  /** give the full query the ranges narrowing found (Selection.narrowed) */
  hints?: boolean;
  /** values of seed inputs, tried after the models */
  seeds?: readonly ReadonlyMap<string, ModelValue>[];
  /**
   * when the full query gives up, search for a model by branch distance
   * (search.ts): "on" answers with it, "measure" only records what it did
   */
  search?: { mode: "on" | "measure"; maxMs: number; maxEvals: number };
}

type Precise = { atom: Atom; c: string; pin: boolean };

/** root op of a branch condition, below negations */
function rootOp(tr: SmtTranslator, id: number): number {
  let n = tr.trace.nodes[id];
  while (n && n[0] === SymOp.LNOT) n = tr.trace.nodes[n[2]];
  return n ? n[0] : 0;
}

/**
 * Answers a query with as little solver work as the refinements allow:
 *   refine    contradiction, or every constraint precise: no solver
 *   relate    the relations between the "?" atoms' terms contradict
 *   abstract  evaluated over abstract values, a "?" atom (or what it implies)
 *             contradicts; those the precise facts entail are dropped
 *   guess     a witness or a recent model also satisfies the "?" atoms
 *   lazy      the solver gets the "?" atoms and only the facts it needs
 *   repair    its model, moved into the refinements, still satisfies "?"
 *   fallback  the full (minimized) query
 *   search    it gave up, and a search by branch distance found a model
 */
export async function refineSolve(
  q: RefineQuery,
  solve: (s: Selection) => Promise<QueryResult>,
  opts: RefineOptions,
): Promise<RefineOutcome> {
  const out: RefineOutcome = {
    result: { fresh: "unsat" }, proof: false, stage: "refine", ms: 0, phaseMs: { refine: 0, relate: 0, abstract: 0, guess: 0, lazy: 0, fallback: 0, search: 0 }, rounds: 0, precise: 0,
    unknownOps: [], dropped: 0, staticVars: 0, witnessFailed: 0, withheld: 0, inconclusive: [], sent: 0, entailed: 0,
  };
  let phase: Phase = "refine";
  let mark = performance.now();
  /** charges the time since the last lap to the current phase, then moves on to `next` */
  const lap = (next: Phase = phase) => {
    const now = performance.now();
    out.phaseMs[phase] += now - mark;
    out.ms += now - mark;
    mark = now;
    phase = next;
  };
  const done = (stage: Stage, result: QueryResult, proof = false) => {
    lap();
    out.stage = stage;
    out.result = result;
    out.proof = proof;
    return out;
  };
  const int = q.tr.numberSort === "Int";

  /** variables with constraints no check here covers: only the solver picks their values */
  const unchecked = new Set([...q.vars.values()].flatMap((v) => (v.domain?.opaque ? [v.name] : [])));

  // ---- 0. refine
  const precise = new Map<string, Precise[]>();
  const unknown: PathAtom[] = [];
  const unknownTexts = new Set<string>();
  const refs = new Map<string, Ref>();
  const add = (p: Precise): boolean => {
    const v = q.vars.get(p.atom.v)!;
    let r = refs.get(v.name);
    if (!r) refs.set(v.name, (r = createRef(v.kind, int, v.domain)));
    let list = precise.get(v.name);
    if (!list) precise.set(v.name, (list = []));
    list.push(p);
    return meet(r, p.atom);
  };
  let contradiction = false;
  for (const a of q.atoms) {
    const atom = classify(q.tr, a.node, a.taken);
    if (atom && q.vars.has(atom.v)) {
      out.precise++;
      contradiction ||= !add({ atom, c: a.c, pin: false });
    } else {
      out.unknownOps.push(rootOp(q.tr, a.node));
      if (!unknownTexts.has(a.c)) unknown.push(a);
      unknownTexts.add(a.c);
    }
    // the path alone is contradictory: a proof, whatever the pins say
    if (contradiction) return done("refine", { fresh: "unsat" }, true);
  }
  const pinned = new Set<string>();
  for (const p of q.pins) {
    const v = q.vars.get(p.name);
    if (!v) continue;
    const atom: Atom =
      typeof p.value === "boolean" ? { kind: "bool", v: p.name, val: p.value }
      : typeof p.value === "string" ? { kind: "str", v: p.name, op: "eq", s: p.value }
      : { kind: "num", v: p.name, op: "=", c: p.value };
    pinned.add(p.c);
    if (!add({ atom, c: p.c, pin: true })) return done("refine", { fresh: "unsat" }, false);
  }

  // contradictions between the terms of "?" atoms (see relate.ts)
  lap("relate");
  let relations: ReturnType<typeof relate> | undefined;
  if (unknown.length) {
    const ranges = [...q.vars.values()].flatMap((v) => (v.domain ? [{ name: v.name, lo: v.domain.lo, hi: v.domain.hi }] : []));
    relations = relate(q.tr, q.atoms, q.pins, ranges);
    if (relations.contradiction) {
      const proof = !q.pins.length || relate(q.tr, q.atoms, [], ranges).contradiction;
      return done("relate", { fresh: "unsat" }, proof);
    }
  }

  // what the "?" atoms' terms can be (see absint.ts)
  lap("abstract");
  let open: PathAtom[] = unknown;
  let implied: Implied | undefined;
  /** the same without the pins: what the path alone implies */
  let unpinned: Implied | undefined;
  if (int && unknown.length) {
    const factsOf = (name: string) => precise.get(name)?.map((p) => p.c) ?? [];
    /** the abstract value of every variable under the precise atoms (and pins) */
    const refined = (pins: boolean) =>
      new Map(
        [...q.vars.values()].map((v): [string, Abs] => {
          let r = pins ? refs.get(v.name) : undefined;
          if (!r) {
            r = createRef(v.kind, int, v.domain);
            for (const p of precise.get(v.name) ?? []) if (!p.pin) meet(r, p.atom);
          }
          return [v.name, abstractOf(r)];
        }),
      );
    const bounds = () => relations && { map: relations.bounds(), sources: [...q.atoms.map((a) => a.c), ...pinned] };
    // without the pins first: a contradiction there is a proof
    const free = propagate(q, unknown, refined(false), factsOf, q.pins.length ? undefined : bounds());
    if (!free) return done("abstract", { fresh: "unsat" }, true);
    const fixedToo = q.pins.length ? propagate(q, unknown, refined(true), factsOf, bounds()) : free;
    if (!fixedToo) return done("abstract", { fresh: "unsat" }, false);
    implied = fixedToo;
    unpinned = free;
    // atoms the precise ones (which stay) entail say nothing more
    const values = refined(true);
    const ev = new AbsEval(q.tr.trace, (name) => values.get(name));
    open = unknown.filter((a) => ev.truth(a.node) !== a.taken);
    out.entailed = unknown.length - open.length;
  }

  // variables the solver has to see
  lap("refine");
  const residual = new Set<string>(q.opaque);
  for (const a of open) for (const v of a.vars) residual.add(v);
  if (q.minimizeOnly) for (const v of precise.keys()) residual.add(v);

  /** values of variables solved here */
  const fixed = new Map<string, ModelValue>();
  for (const [name] of precise) {
    if (residual.has(name)) continue;
    const v = q.vars.get(name)!;
    if (unchecked.has(name)) {
      residual.add(name);
      continue;
    }
    const w = witness(refs.get(name)!, v.concrete, v.bound);
    if (w === undefined) {
      out.witnessFailed++;
      residual.add(name);
    } else fixed.set(name, w);
  }
  out.staticVars = fixed.size;

  /** each residual variable's atoms that entail the rest */
  const kept = new Map<string, Precise[]>();
  for (const [name, list] of precise) {
    if (!residual.has(name)) continue;
    const pin = list.find((p) => p.pin);
    const keep = pin ? [pin] : minimize(list.map((p) => p.atom)).map((i) => list[i]!);
    out.dropped += list.length - keep.length;
    kept.set(name, keep);
  }

  if (!residual.size) return done(out.entailed ? "abstract" : "refine", { fresh: fixed });

  const select = (withheld?: (name: string) => boolean): Selection => {
    const wanted = new Set<string>();
    const vars = new Set<string>();
    for (const a of open) {
      wanted.add(a.c);
      for (const v of a.vars) vars.add(v);
    }
    for (const [name, list] of kept) {
      for (const p of list) {
        if (!p.pin && withheld?.(name)) continue;
        wanted.add(p.c);
        vars.add(name);
      }
    }
    // path order, which the solvers are sensitive to; pins last
    const constraints: string[] = [];
    for (const a of q.atoms) if (wanted.delete(a.c)) constraints.push(a.c);
    return { constraints: [...constraints, ...wanted], vars };
  };
  const ask = async (s: Selection) => {
    out.sent = Math.max(out.sent, s.constraints.filter((c) => !pinned.has(c)).length);
    lap();
    try {
      return await solve(s);
    } finally {
      mark = performance.now();
    }
  };
  const merged = (r: QueryResult): QueryResult =>
    r.fresh instanceof Map ? { ...r, fresh: new Map([...r.fresh, ...fixed]) } : r;

  /** do all "?" atoms hold with these values (others: the run's)? */
  const holds = (values: ReadonlyMap<string, ModelValue>): boolean => {
    const ev = new Evaluator(q.tr.trace, (name): Value | undefined => values.get(name) ?? fixed.get(name) ?? q.vars.get(name)?.concrete);
    for (const a of open) {
      const t = ev.truth(a.node);
      if (t === undefined) {
        out.inconclusive.push(ev.blocked ?? 0);
        return false;
      }
      if (t !== a.taken) return false;
    }
    return true;
  };
  /** the refinement of a variable no precise atom mentions, if its domain has facts */
  const domainRef = (name: string): Ref | undefined => {
    const v = q.vars.get(name);
    return v?.domain?.atoms ? createRef(v.kind, int, v.domain) : undefined;
  };
  const fits = (name: string, value: ModelValue | undefined): value is ModelValue => {
    if (value === undefined) return false;
    const r = refs.get(name) ?? domainRef(name);
    return !r || satisfies(r, value);
  };
  /** a value for `name` inside its refinement, near `prefer` */
  const place = (name: string, prefer: ModelValue | undefined): ModelValue | undefined => {
    const r = refs.get(name);
    if (!r) return prefer;
    const v = q.vars.get(name)!;
    return witness(r, prefer, v.bound);
  };

  const guided = !q.minimizeOnly && open.length > 0;

  // ---- 1. guess (assumptions cannot be checked here)
  lap("guess");
  if (guided && !q.opaque.size && ![...residual].some((n) => unchecked.has(n))) {
    const names = [...residual];
    const attempt = (from: (name: string) => ModelValue | undefined): Map<string, ModelValue> | undefined => {
      const values = new Map<string, ModelValue>();
      for (const name of names) {
        const x = from(name);
        if (!fits(name, x)) return undefined;
        values.set(name, x);
      }
      return holds(values) ? values : undefined;
    };
    const first = attempt((name) => place(name, q.vars.get(name)?.concrete));
    if (first) {
      out.candidate = "witness";
      return done("guess", merged({ fresh: first }));
    }
    // values that also meet what the "?" atoms imply
    if (implied) {
      const narrowed = attempt((name) => {
        const v = q.vars.get(name)!;
        const a = implied.values.get(name);
        return (a && impliedWitness(refs.get(name), a, v.concrete, v.bound)) ?? place(name, v.concrete);
      });
      if (narrowed) {
        out.candidate = "implied";
        return done("guess", merged({ fresh: narrowed }));
      }
    }
    const sources = [
      { candidate: "cached", models: [...opts.models].reverse() },
      { candidate: "seed", models: opts.seeds ?? [] },
    ] as const;
    for (const { candidate, models } of sources) {
      for (const m of models) {
        if (!names.every((n) => m.has(n))) continue;
        const found = attempt((name) => m.get(name));
        if (found) {
          out.candidate = candidate;
          return done("guess", merged({ fresh: found }));
        }
      }
    }
  }

  // ---- 2. lazy: withhold string facts, which cost the solver most
  lap("lazy");
  const withholdable = [...kept].filter(([name, list]) => q.vars.get(name)!.kind === SymKind.STR && list.some((p) => !p.pin));
  if (guided && opts.rounds > 0 && withholdable.length) {
    const withheld = new Set(withholdable.map(([name]) => name));
    const count = () => [...withheld].reduce((n, name) => n + kept.get(name)!.filter((p) => !p.pin).length, 0);
    while (out.rounds < opts.rounds && withheld.size) {
      const sel = select((name) => withheld.has(name));
      out.rounds++;
      const r = await ask(sel);
      if (r.fresh === "unsat") {
        out.withheld = count();
        return done("lazy", r, !sel.constraints.some((c) => pinned.has(c)));
      }
      if (r.fresh === "error") return done("lazy", r);
      if (!(r.fresh instanceof Map)) break;
      const values = new Map<string, ModelValue>();
      for (const name of residual) {
        const x = r.fresh.get(name) ?? q.vars.get(name)?.concrete;
        if (x !== undefined) values.set(name, x);
      }
      const violated = [...kept.keys()].filter((name) => !fits(name, values.get(name)));
      if (!violated.length) {
        out.withheld = count();
        return done("lazy", merged({ fresh: values }));
      }
      // move each violating value into its refinement; if the "?" atoms
      // still hold, no further solving is needed
      if (!violated.some((name) => q.opaque.has(name))) {
        const repaired = new Map(values);
        const ok = violated.every((name) => {
          const x = place(name, values.get(name));
          if (x !== undefined) repaired.set(name, x);
          return x !== undefined;
        });
        if (ok && holds(repaired)) {
          out.withheld = count();
          return done("repair", merged({ fresh: repaired }));
        }
      }
      // a violated atom the solver was given: do not loop on it
      if (!violated.some((name) => withheld.has(name))) break;
      for (const name of violated) withheld.delete(name);
    }
  }

  // ---- 3. fallback
  lap("fallback");
  const sel = select();
  // (not for the lazy rounds: their constraints need not imply the hints)
  if (unpinned && opts.hints) sel.narrowed = hintsFor(q, unpinned, sel.vars);
  const r = await ask(sel);
  if (r.fresh === "unknown" && opts.search && guided && !q.opaque.size && ![...residual].some((n) => unchecked.has(n))) {
    const names = [...residual];
    const problem: Parameters<typeof search>[0] = {
      trace: q.tr.trace,
      atoms: open,
      vars: names.map((name) => {
        const v = q.vars.get(name)!;
        const start = place(name, v.concrete) ?? v.concrete;
        return { name, kind: v.kind, start: start ?? (v.kind === SymKind.STR ? "" : v.kind === SymKind.BOOL ? false : 0) };
      }),
      env: (name) => fixed.get(name) ?? q.vars.get(name)?.concrete,
      project: (name, value) => {
        const v = q.vars.get(name)!;
        if (typeof value === "number" && (Math.abs(value) > v.bound || (int && !Number.isInteger(value)))) return undefined;
        const x = place(name, value);
        return fits(name, x) ? x : undefined;
      },
      maxMs: opts.search.maxMs,
      maxEvals: opts.search.maxEvals,
    };
    lap("search");
    const found = search(problem);
    if (process.env.CONCOLIC_SEARCH_CORPUS) dumpProblem(process.env.CONCOLIC_SEARCH_CORPUS, q, open, problem, sel, fixed);
    out.search = found;
    if (opts.search.mode === "on" && found.values) return done("search", merged({ fresh: found.values }));
  }
  return done("fallback", merged(r), r.fresh === "unsat" && !sel.constraints.some((c) => pinned.has(c)));
}

/** CONCOLIC_SEARCH_CORPUS=<file>: every problem the search is given, one JSON line each (see search.ts ProblemDump) */
function dumpProblem(
  file: string,
  q: RefineQuery,
  open: readonly PathAtom[],
  problem: Parameters<typeof search>[0],
  sel: Selection,
  fixed: ReadonlyMap<string, ModelValue>,
): void {
  const sort = q.tr.numberSort;
  const decl = (name: string, kind: number) =>
    `(declare-const ${smtVarName(name)} ${kind === SymKind.BOOL ? "Bool" : kind === SymKind.STR ? "String" : sort})`;
  const aux = q.tr.auxFor(sel.constraints);
  const env: Record<string, ModelValue> = {};
  for (const [name, v] of q.vars) if (v.concrete !== undefined) env[name] = v.concrete;
  for (const [name, v] of fixed) env[name] = v;
  const bounds: Record<string, number> = {};
  for (const [name, v] of q.vars) bounds[name] = v.bound;
  const dump: ProblemDump = {
    nodes: reachable(q.tr.trace, open.map((a) => a.node)),
    strs: q.tr.trace.strs ?? [],
    vars: q.tr.trace.vars,
    atoms: open.map((a) => ({ node: a.node, taken: a.taken })),
    search: problem.vars.map((v) => ({ ...v })),
    env,
    bounds,
    decls: [...[...sel.vars].map((n) => decl(n, q.vars.get(n)?.kind ?? SymKind.NUM)), ...aux.decls],
    asserts: [...sel.constraints, ...aux.defs],
  };
  appendFileSync(file, JSON.stringify(dump) + "\n");
}

// ---- session state ---------------------------------------------------------

/**
 * How many lazy rounds are worth it: down to one while they rarely settle a
 * query, so the loop never costs much more than the full query alone.
 */
export class RoundBudget {
  readonly max: number;
  #tried = 0;
  #settled = 0;

  constructor(max: number) {
    this.max = max;
  }

  get rounds(): number {
    return this.#tried >= 20 && this.#settled / this.#tried < 0.3 ? Math.min(1, this.max) : this.max;
  }

  /** a query went into the lazy stage; `settled` if it never needed the fallback */
  note(settled: boolean): void {
    // recent queries count most
    if (this.#tried >= 200) {
      this.#tried /= 2;
      this.#settled /= 2;
    }
    this.#tried++;
    if (settled) this.#settled++;
  }
}

// ---- statistics ------------------------------------------------------------

const OP_NAMES = new Map<number, string>(Object.entries(SymOp).map(([name, op]) => [op, name]));

export function opName(op: number): string {
  return OP_NAMES.get(op) ?? "OTHER";
}

export interface RefineStats {
  /** queries the pass ran on */
  queries: number;
  /** time spent in the pass itself, solver calls excluded */
  ms: number;
  /** the same by what ran (see Phase) */
  phaseMs: Record<Phase, number>;
  /** the same by the stage the query ended in: what each stage's queries cost the pass in all */
  stageMs: Record<Stage, number>;
  /** queries answered with no solver call */
  decided: { unsat: number; sat: number };
  /** where each query was resolved */
  byStage: Record<Stage, number>;
  /** lazyRounds[n]: queries that used n lazy solver rounds */
  lazyRounds: number[];
  /** unsat proven on a subset of the query */
  lazyUnsat: number;
  /** which candidate source answered in the guess stage */
  candidateHits: { witness: number; implied: number; cached: number; seed: number };
  /** "?" atoms dropped because precise ones entail them */
  atomsEntailed: number;
  /** candidate checks the evaluator could not decide */
  evalInconclusive: number;
  /** precise atoms never sent to the solver */
  withheld: number;
  /** current limit on lazy rounds (see RoundBudget) */
  roundsK: number;
  /** branch-distance searches after the solver gave up, by how they ended */
  search: { tried: number; solved: number; blocked: number; stalled: number; budget: number; evals: number; ms: number };
  /** op that stopped a search, by name */
  searchBlockedBy: Record<string, number>;
  /** estimate: each decided query at the mean time of a solver call with its outcome */
  solverMsAvoided: number;
  /** variables solved by a witness and removed from queries */
  staticVars: number;
  /** such variables sent to the solver because no witness was found */
  witnessFailed: number;
  /** how much of the path the domains capture */
  atoms: { precise: number; unknown: number };
  /** atoms removed because others entail them */
  atomsDropped: number;
  /** root op of "?" atoms */
  unknownByOp: Record<string, number>;
}

export function emptyRefineStats(): RefineStats {
  return {
    queries: 0, ms: 0, decided: { unsat: 0, sat: 0 },
    phaseMs: { refine: 0, relate: 0, abstract: 0, guess: 0, lazy: 0, fallback: 0, search: 0 },
    stageMs: { refine: 0, relate: 0, abstract: 0, guess: 0, lazy: 0, repair: 0, fallback: 0, search: 0 },
    byStage: { refine: 0, relate: 0, abstract: 0, guess: 0, lazy: 0, repair: 0, fallback: 0, search: 0 },
    lazyRounds: [], lazyUnsat: 0, candidateHits: { witness: 0, implied: 0, cached: 0, seed: 0 }, atomsEntailed: 0, evalInconclusive: 0, withheld: 0, roundsK: 0,
    solverMsAvoided: 0, staticVars: 0, witnessFailed: 0, atoms: { precise: 0, unknown: 0 }, atomsDropped: 0, unknownByOp: {},
    search: { tried: 0, solved: 0, blocked: 0, stalled: 0, budget: 0, evals: 0, ms: 0 }, searchBlockedBy: {},
  };
}

/** a - b, field by field (roundsK is a level: a's) */
export function refineStatsDelta(a: RefineStats, b: RefineStats): RefineStats {
  const minus = <T extends Record<string, number>>(x: T, y: T): T =>
    Object.fromEntries(Object.entries(x).map(([k, v]) => [k, v - (y[k] ?? 0)])) as T;
  return {
    queries: a.queries - b.queries,
    ms: a.ms - b.ms,
    phaseMs: minus(a.phaseMs, b.phaseMs),
    stageMs: minus(a.stageMs, b.stageMs),
    decided: minus(a.decided, b.decided),
    byStage: minus(a.byStage, b.byStage),
    lazyRounds: Array.from(a.lazyRounds, (n, i) => (n ?? 0) - (b.lazyRounds[i] ?? 0)),
    lazyUnsat: a.lazyUnsat - b.lazyUnsat,
    candidateHits: minus(a.candidateHits, b.candidateHits),
    atomsEntailed: a.atomsEntailed - b.atomsEntailed,
    evalInconclusive: a.evalInconclusive - b.evalInconclusive,
    withheld: a.withheld - b.withheld,
    roundsK: a.roundsK,
    search: minus(a.search, b.search),
    searchBlockedBy: Object.fromEntries(Object.entries(minus(a.searchBlockedBy, b.searchBlockedBy)).filter(([, n]) => n)),
    solverMsAvoided: a.solverMsAvoided - b.solverMsAvoided,
    staticVars: a.staticVars - b.staticVars,
    witnessFailed: a.witnessFailed - b.witnessFailed,
    atoms: minus(a.atoms, b.atoms),
    atomsDropped: a.atomsDropped - b.atomsDropped,
    unknownByOp: Object.fromEntries(Object.entries(minus(a.unknownByOp, b.unknownByOp)).filter(([, n]) => n)),
  };
}

/** one line for reports */
export function refineSummary(s: RefineStats): string {
  const n = s.decided.sat + s.decided.unsat;
  const pct = s.queries ? Math.round((100 * n) / s.queries) : 0;
  const stages = Object.entries(s.byStage).map(([k, v]) => `${k} ${v}`).join(", ");
  const atoms = s.atoms.precise + s.atoms.unknown;
  return (
    `refinement: ${n}/${s.queries} queries without a solver (${pct}%; ${stages}), ` +
    `${atoms ? Math.round((100 * s.atoms.precise) / atoms) : 0}% of atoms precise, ${Math.round(s.ms)} ms in the pass`
  );
}
