// Bounded strings as bit-vectors. Every query of the small solver tier bounds
// each string input's length (and each number input's range), so it is a
// finite problem: a string becomes a length and one 16-bit code unit per
// position, and concatenation, indexOf, substr, charAt, regex membership and
// friends become finite circuits over those (QF_BV, which solvers bit-blast).
// That decides queries the string theories give up on, and answers the
// common char-level ones several times faster.
//
// The encoding is exact within the bounds: integers get a width wide enough
// for every value their interval (derived from the input ranges) allows, so
// arithmetic never wraps. Anything outside the supported subset throws
// BvUnsupported and the caller uses the string theory instead.
//
// With a `prefix` (see proveBv) strings need no length bound: the first units
// of each stay exact, its length is any a JavaScript string can have, and what
// lies further out is open: a unit there, or whether a match, comparison or
// regex succeeds there, is a fresh unknown. Every real string fits this, so
// unsat proves the query for all lengths; a model means nothing.
import { decodeStrLit, parseSExprs, type CheckOptions, type SExpr, type SmtSolver, type SolveResult } from "./solver.ts";

export class BvUnsupported extends Error {}

const unsupported = (what: string): never => {
  throw new BvUnsupported(what);
};

// ---- integers --------------------------------------------------------------

/** a bit-vector term holding an integer in [lo, hi] (signed, width w) */
interface IntT {
  t: string;
  w: number;
  lo: bigint;
  hi: bigint;
}

const MAX_W = 64;

function bitsFor(a: bigint, b: bigint): number {
  // an empty interval (a > b) still needs room for both ends
  const lo = a < b ? a : b;
  const hi = a < b ? b : a;
  let w = 2;
  while (lo < -(1n << BigInt(w - 1)) || hi > (1n << BigInt(w - 1)) - 1n) w++;
  if (w > MAX_W) unsupported("integer range beyond 64 bits");
  return w;
}

function bvLit(v: bigint, w: number): string {
  return `(_ bv${BigInt.asUintN(w, v)} ${w})`;
}

function konst(v: bigint): IntT {
  const w = bitsFor(v, v);
  return { t: bvLit(v, w), w, lo: v, hi: v };
}

const isConst = (x: IntT) => x.lo === x.hi;

function ext(x: IntT, w: number): string {
  if (x.w === w) return x.t;
  if (isConst(x)) return bvLit(x.lo, w);
  return `((_ sign_extend ${w - x.w}) ${x.t})`;
}

const minB = (...xs: bigint[]) => xs.reduce((a, b) => (b < a ? b : a));
const maxB = (...xs: bigint[]) => xs.reduce((a, b) => (b > a ? b : a));

function arith(op: "bvadd" | "bvsub" | "bvmul", a: IntT, b: IntT): IntT {
  let lo: bigint, hi: bigint;
  if (op === "bvadd") [lo, hi] = [a.lo + b.lo, a.hi + b.hi];
  else if (op === "bvsub") [lo, hi] = [a.lo - b.hi, a.hi - b.lo];
  else {
    const c = [a.lo * b.lo, a.lo * b.hi, a.hi * b.lo, a.hi * b.hi];
    [lo, hi] = [minB(...c), maxB(...c)];
  }
  if (isConst(a) && isConst(b)) return konst(lo);
  const w = Math.max(bitsFor(lo, hi), a.w, b.w);
  return { t: `(${op} ${ext(a, w)} ${ext(b, w)})`, w, lo, hi };
}

function cmp(op: string, a: IntT, b: IntT): string {
  if (isConst(a) && isConst(b)) {
    const [x, y] = [a.lo, b.lo];
    const r = op === "bvslt" ? x < y : op === "bvsle" ? x <= y : op === "bvsgt" ? x > y : op === "bvsge" ? x >= y : x === y;
    return r ? "true" : "false";
  }
  // decided by the intervals alone
  if (op === "bvslt" && a.hi < b.lo) return "true";
  if (op === "bvslt" && a.lo >= b.hi) return "false";
  if (op === "bvsle" && a.hi <= b.lo) return "true";
  if (op === "bvsle" && a.lo > b.hi) return "false";
  if (op === "=" && (a.hi < b.lo || b.hi < a.lo)) return "false";
  if (op === "bvsgt") return cmp("bvslt", b, a);
  if (op === "bvsge") return cmp("bvsle", b, a);
  const w = Math.max(a.w, b.w);
  return `(${op} ${ext(a, w)} ${ext(b, w)})`;
}

function iteInt(c: string, a: IntT, b: IntT): IntT {
  if (c === "true") return a;
  if (c === "false") return b;
  if (a.t === b.t) return a;
  const lo = minB(a.lo, b.lo);
  const hi = maxB(a.hi, b.hi);
  const w = Math.max(a.w, b.w);
  return { t: `(ite ${c} ${ext(a, w)} ${ext(b, w)})`, w, lo, hi };
}

const and = (...xs: string[]): string => {
  const ys = xs.filter((x) => x !== "true");
  if (ys.includes("false")) return "false";
  return ys.length === 0 ? "true" : ys.length === 1 ? ys[0]! : `(and ${ys.join(" ")})`;
};
const or = (...xs: string[]): string => {
  const ys = xs.filter((x) => x !== "false");
  if (ys.includes("true")) return "true";
  return ys.length === 0 ? "false" : ys.length === 1 ? ys[0]! : `(or ${ys.join(" ")})`;
};
const not = (x: string): string => (x === "true" ? "false" : x === "false" ? "true" : `(not ${x})`);
const ite = (c: string, a: string, b: string): string => (c === "true" ? a : c === "false" ? b : a === b ? a : `(ite ${c} ${a} ${b})`);
const implies = (a: string, b: string): string => or(not(a), b);

// ---- strings ---------------------------------------------------------------

const CHAR_W = 16;
const CHAR_SORT = `(_ BitVec ${CHAR_W})`;
const ZERO_CHAR = bvLit(0n, CHAR_W);
const charLit = (c: number) => bvLit(BigInt(c), CHAR_W);

/** longer than any string a JavaScript engine builds (QuickJS stops short of 2^30) */
const MAX_LEN = 2 ** 30;
/** units of each string an open-tail encoding computes exactly by default */
const PREFIX = 4;
/** automaton states over an open string (bounded repetitions are unrolled) */
const MAX_OPEN_STATES = 20_000;
/**
 * Characters of terms one encoding may generate, which bounds the memory it
 * takes: reads from nested concatenations need terms per level, so a few
 * hundred constraints can ask for gigabytes, and the process dies. The
 * largest encoding on the benchmarks is about 1 million; on a target that
 * builds strings one character at a time, none beyond 5.4 million was seen
 * short of tens of millions.
 */
const MAX_ENCODING = 8_000_000;

/** a string term: its length and the code unit at each position */
interface StrT {
  id: number;
  len: IntT;
  /** units computed from the query's terms; no value is longer, unless open */
  max: number;
  /** code unit at constant position k (junk at or past len) */
  at(k: number): string;
  /** the literal value, when constant */
  lit?: string;
}

/** may s be longer than its computed units (open-tail encodings only) */
const isOpen = (s: StrT) => s.len.hi > BigInt(s.max);
const bitLength = (n: number) => n.toString(2).length;

function charInt(c: string): IntT {
  return { t: `((_ zero_extend 1) ${c})`, w: CHAR_W + 1, lo: 0n, hi: 0xffffn };
}

// ---- regular expressions ---------------------------------------------------

type Ranges = [number, number][];

/** does r match the empty string */
function nullable(r: SExpr): boolean {
  if (typeof r === "string") return r === "re.all";
  const [h, ...a] = r;
  if (h === "str.to_re") return typeof a[0] === "string" && a[0] === '""';
  if (h === "re.*" || h === "re.opt") return true;
  if (h === "re.+") return nullable(a[0]!);
  if (h === "re.++") return a.every(nullable);
  if (h === "re.union") return a.some(nullable);
  if (Array.isArray(h) && h[0] === "_" && h[1] === "re.loop") return Number(h[2]) === 0 || nullable(a[0]!);
  if (Array.isArray(h) && h[0] === "_" && h[1] === "re.^") return Number(h[2]) === 0 || nullable(a[0]!);
  return false;
}

/** an NFA with epsilon moves (Thompson construction) */
class Nfa {
  /** matched strings are at most this long: loop counts beyond it add nothing */
  readonly maxLen: number;
  readonly maxStates: number;
  constructor(maxLen: number, maxStates = Infinity) {
    this.maxLen = maxLen;
    this.maxStates = maxStates;
  }
  n = 0;
  eps: number[][] = [];
  moves: { from: number; to: number; r: Ranges }[] = [];
  state(): number {
    if (this.n >= this.maxStates) unsupported("regex too large");
    this.eps.push([]);
    return this.n++;
  }
  build(r: SExpr): [number, number] {
    const s = this.state();
    const f = this.state();
    const seq = (parts: SExpr[]): void => {
      let cur = s;
      for (const p of parts) {
        const [a, b] = this.build(p);
        this.eps[cur]!.push(a);
        cur = b;
      }
      this.eps[cur]!.push(f);
    };
    if (typeof r === "string") {
      if (r === "re.allchar") this.moves.push({ from: s, to: f, r: [[0, 0xffff]] });
      else if (r === "re.all") {
        this.moves.push({ from: s, to: s, r: [[0, 0xffff]] });
        this.eps[s]!.push(f);
      } else if (r !== "re.none") unsupported(`regex ${r}`);
      return [s, f];
    }
    const [h, ...args] = r;
    if (h === "str.to_re") {
      const lit = strLit(args[0]!);
      let cur = s;
      for (let i = 0; i < lit.length; i++) {
        const nx = i === lit.length - 1 ? f : this.state();
        this.moves.push({ from: cur, to: nx, r: [[lit.charCodeAt(i), lit.charCodeAt(i)]] });
        cur = nx;
      }
      if (!lit.length) this.eps[s]!.push(f);
    } else if (h === "re.range") {
      const a = strLit(args[0]!);
      const b = strLit(args[1]!);
      if (a.length === 1 && b.length === 1 && a.charCodeAt(0) <= b.charCodeAt(0)) {
        this.moves.push({ from: s, to: f, r: [[a.charCodeAt(0), b.charCodeAt(0)]] });
      }
    } else if (h === "re.++") seq(args);
    else if (h === "re.union") {
      for (const a of args) {
        const [x, y] = this.build(a);
        this.eps[s]!.push(x);
        this.eps[y]!.push(f);
      }
    } else if (h === "re.*" || h === "re.+" || h === "re.opt") {
      const [x, y] = this.build(args[0]!);
      this.eps[s]!.push(x);
      this.eps[y]!.push(f);
      if (h !== "re.+") this.eps[s]!.push(f);
      if (h !== "re.opt") this.eps[y]!.push(x);
    } else if (Array.isArray(h) && h[0] === "_" && (h[1] === "re.loop" || h[1] === "re.^")) {
      let lo = Number(h[2]);
      let hi = h[1] === "re.^" ? lo : Number(h[3]);
      if (!(hi >= lo)) return [s, f]; // matches nothing
      // On strings of at most maxLen units, at most maxLen iterations are
      // non-empty; empty ones only matter to reach lo, which needs r nullable.
      if (lo > this.maxLen) {
        if (!nullable(args[0]!)) return [s, f];
        lo = this.maxLen;
      }
      hi = Math.max(lo, Math.min(hi, this.maxLen));
      // copies in a row, each from the lo-th on with a way out. (A chain of
      // optional copies would let every state skip to every later copy:
      // quadratically many moves to encode at each position.)
      let cur = s;
      for (let i = 0; i < hi; i++) {
        const [x, y] = this.build(args[0]!);
        if (i >= lo) this.eps[cur]!.push(f);
        this.eps[cur]!.push(x);
        cur = y;
      }
      this.eps[cur]!.push(f);
    } else unsupported(`regex ${JSON.stringify(h)}`);
    return [s, f];
  }
}

/** do the ranges together hold every code unit */
function coversAll(r: Ranges): boolean {
  let next = 0;
  for (const [lo, hi] of [...r].sort((a, b) => a[0] - b[0])) {
    if (lo > next) return false;
    next = Math.max(next, hi + 1);
  }
  return next > 0xffff;
}

function strLit(e: SExpr): string {
  if (typeof e !== "string" || !e.startsWith('"')) return unsupported("non-literal in regex");
  const v = decodeStrLit(e);
  for (const ch of v) if (ch.codePointAt(0)! > 0xffff) unsupported("character outside the BMP");
  return v;
}

function inRanges(c: string, r: Ranges): string {
  const parts: string[] = [];
  for (const [lo, hi] of r) {
    if (lo <= 0 && hi >= 0xffff) return "true";
    if (lo === hi) parts.push(`(= ${c} ${charLit(lo)})`);
    else parts.push(and(lo > 0 ? `(bvule ${charLit(lo)} ${c})` : "true", hi < 0xffff ? `(bvule ${c} ${charLit(hi)})` : "true"));
  }
  return or(...parts);
}

// ---- the encoder -----------------------------------------------------------

type Value = { k: "bool"; t: string } | { k: "int"; v: IntT } | { k: "str"; v: StrT };

interface VarInfo {
  name: string;
  sort: "String" | "Int" | "Bool";
  /** String: length range; Int: range */
  min?: number;
  max?: number;
  lo?: bigint;
  hi?: bigint;
}

class Encoder {
  vars = new Map<string, VarInfo>();
  /** define-funs from the query, translated on first use */
  funs = new Map<string, SExpr>();
  funMemo = new Map<string, Value>();
  /** generated definitions, in dependency order */
  out: string[] = [];
  defined = new Map<string, string>();
  /** the stages of each shifter (see shifted) */
  shifters = new Map<string, Map<string, string>>();
  strs = new Map<string, StrT>();
  nextId = 0;
  /** characters of terms generated so far (see spend) */
  size = 0;
  /** lambda parameters in scope */
  env = new Map<string, Value>();
  /** units of a string variable computed from its own (Infinity: all of them) */
  readonly prefix: number;
  /** the unknowns of an open-tail encoding, by what each stands for */
  unknowns = new Map<string, string>();

  constructor(prefix = Infinity) {
    this.prefix = prefix;
  }

  /**
   * Counts a generated term towards MAX_ENCODING. Whatever loops over a
   * string's positions must pass its terms through here.
   */
  spend(term: string): string {
    if ((this.size += term.length) > MAX_ENCODING) unsupported("encoding too large");
    return term;
  }

  /**
   * An unconstrained constant standing for something past the computed units.
   * A key must determine the real value it stands for: sharing one between two
   * different values would make proofs wrong.
   */
  unknown(key: string, sort: string): string {
    let name = this.unknowns.get(key);
    if (!name) {
      this.unknowns.set(key, (name = `|$open${this.unknowns.size}|`));
      this.out.push(`(declare-const ${name} ${sort})`);
    }
    return name;
  }

  /** the string `build` makes, once per key, so equal terms share their unknowns */
  strOnce(key: string, build: () => StrT): StrT {
    let s = this.strs.get(key);
    if (!s) this.strs.set(key, (s = build()));
    return s;
  }

  /** a short name for `body` (shared when the same body comes up again) */
  define(body: string, sort: string): string {
    // atoms and literals need no name
    if (!body.includes(" ") || /^\(_ bv\d+ \d+\)$/.test(body)) return body;
    const key = `${sort} ${body}`;
    const hit = this.defined.get(key);
    if (hit) return hit;
    const name = `|$b${this.defined.size}|`;
    this.out.push(`(define-fun ${name} () ${sort} ${this.spend(body)})`);
    this.defined.set(key, name);
    return name;
  }

  strVar(v: VarInfo): StrT {
    const max = this.units(v);
    const lenW = bitsFor(0n, BigInt(v.max!));
    const id = this.nextId++;
    return {
      id,
      len: { t: lenName(v.name), w: lenW, lo: BigInt(minLen(v)), hi: BigInt(v.max!) },
      max,
      at: (k) => (k < max ? charName(v.name, k) : k < v.max! ? this.unknown(`${id} at ${k}`, CHAR_SORT) : ZERO_CHAR),
    };
  }

  /** code units of a string variable that get a constant each */
  units(v: VarInfo): number {
    return Math.min(v.max!, this.prefix);
  }

  /**
   * A derived string whose code units are defined once per position. When it is
   * open, `at` must also answer for positions from max on.
   */
  derived(len: IntT, max: number, at: (k: number) => string): StrT {
    const memo = new Map<number, string>();
    const open = len.hi > BigInt(max);
    return {
      id: this.nextId++,
      len: this.nameInt(len),
      max,
      at: (k) => {
        if (k >= max && !(open && BigInt(k) < len.hi)) return ZERO_CHAR;
        let c = memo.get(k);
        if (c === undefined) {
          c = this.define(at(k), CHAR_SORT);
          memo.set(k, c);
        }
        return c;
      },
    };
  }

  literal(s: string): StrT {
    const hit = this.strs.get(`lit:${s}`);
    if (hit) return hit;
    for (const ch of s) if (ch.codePointAt(0)! > 0xffff) unsupported("character outside the BMP");
    const t: StrT = { id: this.nextId++, len: konst(BigInt(s.length)), max: s.length, at: (k) => (k < s.length ? charLit(s.charCodeAt(k)) : ZERO_CHAR), lit: s };
    this.strs.set(`lit:${s}`, t);
    return t;
  }

  concat(parts: StrT[]): StrT {
    // merge literals, drop empty ones
    const ps: StrT[] = [];
    for (const p of parts) {
      const last = ps[ps.length - 1];
      if (p.lit === "") continue;
      if (p.lit !== undefined && last?.lit !== undefined) ps[ps.length - 1] = this.literal(last.lit + p.lit);
      else ps.push(p);
    }
    if (ps.length === 0) return this.literal("");
    if (ps.length === 1) return ps[0]!;
    return this.strOnce(`cat ${ps.map((p) => p.id).join(" ")}`, () => this.join(ps));
  }

  join(ps: StrT[]): StrT {
    let len = ps[0]!.len;
    for (const p of ps.slice(1)) len = arith("bvadd", len, p.len);
    const max = ps.reduce((a, p) => a + p.max, 0);
    // offsets of each part (constant while every length before is)
    const offs: IntT[] = [konst(0n)];
    for (const p of ps) offs.push(this.nameInt(arith("bvadd", offs[offs.length - 1]!, p.len)));
    const reads = ps.map((p, i) => this.shifted(p, offs[i]!, -1));
    return this.derived(len, max, (k) => {
      const K = konst(BigInt(k));
      let body = ZERO_CHAR;
      for (let i = ps.length - 1; i >= 0; i--) {
        // k lies in part i when o <= k < o + len_i
        if (offs[i]!.lo > BigInt(k)) continue;
        const inPart = cmp("bvslt", K, offs[i + 1]!);
        if (inPart !== "false") body = ite(inPart, reads[i]!(k), body);
      }
      return body;
    });
  }

  /**
   * s read at k + off (dir 1) or k - off (dir -1) for constant k, as a barrel
   * shifter over the bits of off. All k share its stages, so reading n units
   * takes O(n log(range of off)) terms, not one per unit and offset. Where
   * the position falls outside s the unit is junk: no caller relies on it.
   * Reading backwards, it also is junk where off > k.
   */
  shifted(s: StrT, off: IntT, dir: 1 | -1): (k: number) => string {
    const base = Number(off.lo);
    if (isConst(off)) {
      return (k) => {
        const p = k + dir * base;
        return p >= 0 ? s.at(p) : ZERO_CHAR;
      };
    }
    const open = isOpen(s);
    const d = this.nameInt(arith("bvsub", off, konst(off.lo)));
    const key = `${s.id} ${dir} ${base} ${off.t}`;
    let stages = this.shifters.get(key);
    if (!stages) this.shifters.set(key, (stages = new Map()));
    const bit = (b: number) => this.define(`(= ((_ extract ${b} ${b}) ${d.t}) #b1)`, "Bool");
    /** the unit at p + dir * (the low `level` bits of d) */
    const stage = (level: number, p: number): string => {
      const reach = 2 ** level - 1;
      const [first, last] = dir > 0 ? [p, p + reach] : [p - reach, p];
      if (last < 0) return ZERO_CHAR;
      if (level === 0) return s.at(p);
      // wholly past the computed units: some unit of an open string
      if (first >= s.max) return open ? this.unknown(`${key} stage ${level} ${p}`, CHAR_SORT) : ZERO_CHAR;
      const at = `${level} ${p}`;
      let r = stages.get(at);
      if (r === undefined) {
        const b = level - 1;
        r = stage(b, p);
        // (d has no bits this high: they are zero)
        if (b < d.w - 1) r = this.define(ite(bit(b), stage(b, p + dir * 2 ** b), r), CHAR_SORT);
        stages.set(at, r);
      }
      return r;
    };
    if (dir < 0) {
      // bits enough for offsets up to k
      return (k) => {
        const top = Math.min(Number(off.hi), k);
        return top < base ? ZERO_CHAR : stage(bitLength(top - base), k - base);
      };
    }
    // an offset beyond s.max leaves the computed units whatever k is
    const bits = bitLength(Math.max(0, Math.min(Number(off.hi), s.max) - base));
    return (k) => {
      const c = stage(bits, k + base);
      if (!open) return c;
      const far = cmp("bvslt", konst(BigInt(2 ** bits - 1)), d);
      if (far === "false") return c;
      return this.define(ite(far, this.unknown(`${key} far ${k}`, CHAR_SORT), c), CHAR_SORT);
    };
  }

  substr(s: StrT, i: IntT, n: IntT): StrT {
    const key = (x: IntT) => (isConst(x) ? `${x.lo}` : x.t);
    return this.strOnce(`sub ${s.id} ${key(i)} ${key(n)}`, () => this.slice(s, i, n));
  }

  slice(s: StrT, i: IntT, n: IntT): StrT {
    const valid = and(cmp("bvsle", konst(0n), i), cmp("bvslt", i, s.len), cmp("bvslt", konst(0n), n));
    const rest = arith("bvsub", s.len, i);
    const take = iteInt(cmp("bvslt", n, rest), n, rest);
    const len = iteInt(valid, take, konst(0n));
    let max = s.max;
    let longest = s.len.hi;
    if (isConst(n)) {
      max = Math.min(max, Math.max(0, Number(n.lo)));
      longest = minB(longest, maxB(0n, n.lo));
    }
    if (isConst(i)) {
      max = Math.min(max, Math.max(0, s.max - Number(i.lo)));
      longest = minB(longest, maxB(0n, s.len.hi - i.lo));
    }
    const tight: IntT = { ...len, lo: maxB(len.lo, 0n), hi: minB(len.hi, longest) };
    // units matter only in a valid slice, where 0 <= i < len(s)
    const start = isConst(i) || i.lo >= 0n ? i : iteInt(valid, { ...i, lo: 0n, hi: maxB(0n, minB(i.hi, s.len.hi)) }, konst(0n));
    return this.derived(tight, max, this.shifted(s, this.nameInt(start), 1));
  }

  /** does t occur in s at position p (p constant) */
  occursAt(s: StrT, t: StrT, p: number): string {
    if (p + Number(t.len.lo) > Number(s.len.hi) && t.max > 0) return "false";
    // (searches build these for every position without naming them)
    const conds = [this.spend(cmp("bvsle", arith("bvadd", konst(BigInt(p)), t.len), s.len))];
    for (let k = 0; k < t.max && p + k < Number(s.len.hi); k++) {
      const eq = `(= ${s.at(p + k)} ${t.at(k)})`;
      conds.push(this.spend(t.lit !== undefined ? eq : implies(cmp("bvslt", konst(BigInt(k)), t.len), eq)));
    }
    if (isOpen(t)) conds.push(this.tail(t, `occurs ${s.id} ${t.id} ${p}`));
    return and(...conds);
  }

  /** an unknown that must hold where t is longer than its computed units */
  tail(t: StrT, key: string): string {
    return implies(cmp("bvslt", konst(BigInt(t.max)), t.len), this.unknown(key, "Bool"));
  }

  indexOf(s: StrT, t: StrT, i: IntT): IntT {
    const inRange = and(cmp("bvsle", konst(0n), i), cmp("bvsle", i, s.len));
    // matches at positions up to `last` lie within the computed units
    const last = Math.max(-1, s.max - Number(t.len.lo));
    let r: IntT = isOpen(s) ? this.matchBeyond(s, t, i, last) : konst(-1n);
    for (let p = last; p >= 0; p--) {
      const at = konst(BigInt(p));
      const m = and(cmp("bvsle", i, at), this.occursAt(s, t, p));
      if (m === "false") continue;
      r = iteInt(m, at, r);
    }
    r = iteInt(inRange, r, konst(-1n));
    if (t.len.lo === 0n) r = iteInt(cmp("=", t.len, konst(0n)), iteInt(inRange, i, konst(-1n)), r);
    return this.nameInt(r);
  }

  /** an open s may first match past `last`: at an unknown position, or -1 */
  matchBeyond(s: StrT, t: StrT, i: IntT, last: number): IntT {
    const w = bitsFor(-1n, s.len.hi);
    const name = this.unknown(`index ${s.id} ${t.id} ${isConst(i) ? i.lo : i.t}`, `(_ BitVec ${w})`);
    // any value of the width, until the conditions confine it
    const any: IntT = { t: name, w, lo: -(1n << BigInt(w - 1)), hi: (1n << BigInt(w - 1)) - 1n };
    const ok = and(cmp("bvslt", konst(BigInt(last)), any), cmp("bvsle", i, any), cmp("bvsle", arith("bvadd", any, t.len), s.len));
    return iteInt(ok, { ...any, lo: BigInt(last + 1), hi: s.len.hi }, konst(-1n));
  }

  suffixOf(t: StrT, s: StrT): string {
    const fits = cmp("bvsle", t.len, s.len);
    if (fits === "false") return fits;
    // where t fits, it starts at a position that is not negative
    const off = arith("bvsub", s.len, t.len);
    const start = off.lo >= 0n ? off : iteInt(fits, { ...off, lo: 0n, hi: maxB(0n, off.hi) }, konst(0n));
    const at = this.shifted(s, this.nameInt(start), 1);
    const conds = [fits];
    for (let k = 0; k < t.max; k++) conds.push(this.spend(implies(cmp("bvslt", konst(BigInt(k)), t.len), `(= ${at(k)} ${t.at(k)})`)));
    if (isOpen(t)) conds.push(this.tail(t, `suffix ${s.id} ${t.id}`));
    return and(...conds);
  }

  contains(s: StrT, t: StrT): string {
    // (which agrees with indexOf on the unknown position of a far match)
    if (isOpen(s)) return cmp("bvsge", this.indexOf(s, t, konst(0n)), konst(0n));
    const ms: string[] = [];
    for (let p = 0; p + Number(t.len.lo) <= s.max; p++) ms.push(this.occursAt(s, t, p));
    return or(cmp("=", t.len, konst(0n)), ...ms);
  }

  nameInt(x: IntT): IntT {
    if (isConst(x) || !x.t.startsWith("(")) return x;
    return { ...x, t: this.define(x.t, `(_ BitVec ${x.w})`) };
  }

  strEq(a: StrT, b: StrT): string {
    if (a === b) return "true";
    const conds = [cmp("=", a.len, b.len)];
    // the units both may have, as far as either side computes them
    const longest = Number(minB(a.len.hi, b.len.hi));
    const n = Math.min(longest, Math.max(a.max, b.max));
    for (let k = 0; k < n; k++) conds.push(this.spend(implies(cmp("bvslt", konst(BigInt(k)), a.len), `(= ${a.at(k)} ${b.at(k)})`)));
    if (n < longest) {
      const [x, y] = a.id < b.id ? [a.id, b.id] : [b.id, a.id];
      conds.push(implies(cmp("bvslt", konst(BigInt(n)), a.len), this.unknown(`equal ${x} ${y}`, "Bool")));
    }
    return and(...conds);
  }

  /** str.< (strict) or str.<= : lexicographic by code unit */
  strLess(a: StrT, b: StrT, orEqual: boolean): string {
    const longest = Number(minB(a.len.hi, b.len.hi));
    const n = Math.min(longest, Math.max(a.max, b.max));
    const outs: string[] = [];
    let samePrefix = "true";
    for (let k = 0; k <= n; k++) {
      const K = konst(BigInt(k));
      const aEnds = cmp("=", a.len, K);
      const bLonger = cmp("bvslt", K, b.len);
      outs.push(and(samePrefix, aEnds, orEqual ? "true" : bLonger));
      const both = and(cmp("bvslt", K, a.len), bLonger);
      if (k < n) {
        outs.push(and(samePrefix, both, `(bvult ${a.at(k)} ${b.at(k)})`));
        samePrefix = this.define(and(samePrefix, both, `(= ${a.at(k)} ${b.at(k)})`), "Bool");
      } else if (n < longest) {
        // both go on past the computed units: unknown
        outs.push(and(samePrefix, both, this.unknown(`${orEqual ? "<=" : "<"} ${a.id} ${b.id}`, "Bool")));
      }
    }
    return or(...outs);
  }

  inRe(s: StrT, r: SExpr): string {
    const open = isOpen(s);
    const nfa = new Nfa(Number(s.len.hi), open ? MAX_OPEN_STATES : Infinity);
    const [start, final] = nfa.build(r);
    // epsilon closures
    const clo: number[][] = [];
    for (let q = 0; q < nfa.n; q++) {
      const seen = new Set([q]);
      const st = [q];
      while (st.length) for (const x of nfa.eps[st.pop()!]!) if (!seen.has(x)) (seen.add(x), st.push(x));
      clo.push([...seen]);
    }
    const accepting = new Set(clo.flatMap((c, q) => (c.includes(final) ? [q] : [])));
    const own: { to: number; r: Ranges }[][] = Array.from({ length: nfa.n }, () => []);
    for (const m of nfa.moves) own[m.from]!.push(m);
    /** the moves a state or its epsilon successors make, each once */
    const movesFrom = clo.map((c) => [...new Map(c.flatMap((x) => own[x]!.map((m) => [`${m.to} ${m.r}`, m] as const))).values()]);
    let cur = new Map<number, string>([[start, "true"]]);
    const accept: string[] = [];
    for (let p = 0; ; p++) {
      const acc = or(...[...cur].filter(([q]) => accepting.has(q)).map(([, v]) => v));
      if (acc !== "false") accept.push(and(cmp("=", s.len, konst(BigInt(p))), acc));
      if (p >= s.max && open && cur.size) accept.push(this.beyond(s, r, p, cur, accepting, movesFrom, final, nfa));
      if (p >= s.max || cur.size === 0) break;
      const c = s.at(p);
      const next = new Map<number, string[]>();
      for (const [q, v] of cur) {
        for (const m of movesFrom[q]!) {
          const g = and(v, this.define(inRanges(c, m.r), "Bool"));
          if (g === "false") continue;
          const l = next.get(m.to) ?? [];
          l.push(g);
          next.set(m.to, l);
        }
      }
      cur = new Map();
      for (const [q, gs] of next) cur.set(q, this.define(or(...gs), "Bool"));
    }
    return or(...accept);
  }

  /**
   * Acceptance of a string longer than the p units read, which left the
   * automaton in the states `cur`: certain in a state that accepts everything,
   * impossible in states that cannot reach the end, unknown otherwise.
   */
  beyond(
    s: StrT,
    r: SExpr,
    p: number,
    cur: Map<number, string>,
    accepting: Set<number>,
    movesFrom: { to: number; r: Ranges }[][],
    final: number,
    nfa: Nfa,
  ): string {
    // the largest set of accepting states that has, on every unit, a move back into it
    const all = new Set(accepting);
    for (let shrunk = true; shrunk; ) {
      shrunk = false;
      for (const q of all) {
        const ranges = movesFrom[q]!.filter((m) => all.has(m.to)).flatMap((m) => m.r);
        if (!coversAll(ranges)) (all.delete(q), (shrunk = true));
      }
    }
    // states from which the final one can be reached
    const into: number[][] = Array.from({ length: nfa.n }, () => []);
    nfa.eps.forEach((to, from) => to.forEach((q) => into[q]!.push(from)));
    for (const m of nfa.moves) if (m.r.length) into[m.to]!.push(m.from);
    const alive = new Set([final]);
    for (const q of alive) for (const x of into[q]!) alive.add(x);
    const sure = or(...[...cur].filter(([q]) => all.has(q)).map(([, v]) => v));
    const may = or(...[...cur].filter(([q]) => alive.has(q)).map(([, v]) => v));
    if (may === "false") return may;
    const unknown = this.unknown(`matches ${s.id} ${JSON.stringify(r)}`, "Bool");
    return and(cmp("bvslt", konst(BigInt(p)), s.len), or(sure, and(may, unknown)));
  }

  fromInt(n: IntT): StrT {
    // decimal digits of n >= 0; "" for negative n
    const hi = n.hi < 0n ? 0n : n.hi;
    const digits = Math.max(1, hi.toString().length);
    const w = Math.max(n.w, bitsFor(0n, 10n ** BigInt(digits)));
    const N = ext(n, w);
    let len: IntT = konst(BigInt(digits));
    for (let d = digits - 1; d >= 1; d--) len = iteInt(`(bvslt ${N} ${bvLit(10n ** BigInt(d), w)})`, konst(BigInt(d)), len);
    len = iteInt(`(bvslt ${N} ${bvLit(0n, w)})`, konst(0n), len);
    len = this.nameInt(len);
    // digit k from the right
    // the digit (0..9) at width w, then '0' + digit as a code unit
    const digit = (k: number) => {
      const rem = `(bvurem (bvudiv ${N} ${bvLit(10n ** BigInt(k), w)}) ${bvLit(10n, w)})`;
      const unit = w >= CHAR_W ? `((_ extract ${CHAR_W - 1} 0) ${rem})` : `((_ zero_extend ${CHAR_W - w}) ${rem})`;
      return this.define(`(bvadd ${unit} ${charLit(48)})`, CHAR_SORT);
    };
    return this.derived(len, digits, (p) => {
      // position p of a len-digit number is digit len-1-p from the right
      let body = ZERO_CHAR;
      for (let l = digits; l > p; l--) body = ite(cmp("=", len, konst(BigInt(l))), digit(l - 1 - p), body);
      return body;
    });
  }

  toInt(s: StrT): IntT {
    if (isOpen(s)) unsupported("str.to_int of an open string");
    if (s.max > 18) unsupported("str.to_int of a long string");
    const hi = 10n ** BigInt(Math.max(1, s.max)) - 1n;
    const w = Math.max(bitsFor(-1n, hi), CHAR_W + 1);
    let v = bvLit(0n, w);
    let allDigits = "true";
    for (let k = 0; k < s.max; k++) {
      const inside = cmp("bvslt", konst(BigInt(k)), s.len);
      const c = s.at(k);
      const isDigit = and(`(bvule ${charLit(48)} ${c})`, `(bvule ${c} ${charLit(57)})`);
      allDigits = this.define(and(allDigits, implies(inside, isDigit)), "Bool");
      const d = `((_ zero_extend ${w - CHAR_W}) (bvsub ${c} ${charLit(48)}))`;
      v = this.define(ite(inside, `(bvadd (bvmul ${v} ${bvLit(10n, w)}) ${d})`, v), `(_ BitVec ${w})`);
    }
    const ok = and(cmp("bvslt", konst(0n), s.len), allDigits);
    return this.nameInt({ t: ite(ok, v, bvLit(-1n, w)), w, lo: -1n, hi });
  }

  // ---- terms ----

  term(e: SExpr): Value {
    if (typeof e === "string") return this.atom(e);
    const [h, ...a] = e;
    if (Array.isArray(h)) {
      if (h[0] === "_" && h[1] === "re.loop") return unsupported("regex outside str.in_re");
      return unsupported(`application ${JSON.stringify(h)}`);
    }
    switch (h) {
      case "not":
        return { k: "bool", t: not(this.bool(a[0]!)) };
      case "and":
        return { k: "bool", t: and(...a.map((x) => this.bool(x))) };
      case "or":
        return { k: "bool", t: or(...a.map((x) => this.bool(x))) };
      case "=>":
        return { k: "bool", t: implies(this.bool(a[0]!), this.bool(a[1]!)) };
      case "xor":
        return { k: "bool", t: `(xor ${this.bool(a[0]!)} ${this.bool(a[1]!)})` };
      case "=":
      case "distinct": {
        const x = this.term(a[0]!);
        const y = this.term(a[1]!);
        let t: string;
        if (x.k === "str" && y.k === "str") t = this.strEq(x.v, y.v);
        else if (x.k === "int" && y.k === "int") t = cmp("=", x.v, y.v);
        else if (x.k === "bool" && y.k === "bool") t = `(= ${x.t} ${y.t})`;
        else return unsupported("= over mixed sorts");
        if (a.length > 2) return unsupported("chained =");
        return { k: "bool", t: h === "=" ? t : not(t) };
      }
      case "ite": {
        const c = this.bool(a[0]!);
        const x = this.term(a[1]!);
        const y = this.term(a[2]!);
        if (x.k === "bool" && y.k === "bool") return { k: "bool", t: ite(c, x.t, y.t) };
        if (x.k === "int" && y.k === "int") return { k: "int", v: iteInt(c, x.v, y.v) };
        if (x.k === "str" && y.k === "str") {
          const xs = x.v;
          const ys = y.v;
          if (c === "true") return x;
          if (c === "false") return y;
          const pick = () => this.derived(iteInt(c, xs.len, ys.len), Math.max(xs.max, ys.max), (k) => ite(c, xs.at(k), ys.at(k)));
          return { k: "str", v: this.strOnce(`ite ${c} ${xs.id} ${ys.id}`, pick) };
        }
        return unsupported("ite over mixed sorts");
      }
      case "<":
      case "<=":
      case ">":
      case ">=": {
        const op = h === "<" ? "bvslt" : h === "<=" ? "bvsle" : h === ">" ? "bvsgt" : "bvsge";
        if (a.length !== 2) return unsupported(`chained ${h}`);
        return { k: "bool", t: cmp(op, this.int(a[0]!), this.int(a[1]!)) };
      }
      case "+": {
        let r = this.int(a[0]!);
        for (const x of a.slice(1)) r = arith("bvadd", r, this.int(x));
        return { k: "int", v: r };
      }
      case "-": {
        if (a.length === 1) return { k: "int", v: arith("bvsub", konst(0n), this.int(a[0]!)) };
        let r = this.int(a[0]!);
        for (const x of a.slice(1)) r = arith("bvsub", r, this.int(x));
        return { k: "int", v: r };
      }
      case "*": {
        let r = this.int(a[0]!);
        for (const x of a.slice(1)) r = arith("bvmul", r, this.int(x));
        return { k: "int", v: r };
      }
      case "abs": {
        const x = this.int(a[0]!);
        if (x.lo >= 0n) return { k: "int", v: x };
        return { k: "int", v: iteInt(cmp("bvslt", x, konst(0n)), arith("bvsub", konst(0n), x), x) };
      }
      case "div":
      case "mod":
        return { k: "int", v: this.divMod(h, this.int(a[0]!), this.int(a[1]!)) };
      case "str.++":
        return { k: "str", v: this.concat(a.map((x) => this.str(x))) };
      case "str.len":
        return { k: "int", v: this.str(a[0]!).len };
      case "str.substr":
        return { k: "str", v: this.substr(this.str(a[0]!), this.int(a[1]!), this.int(a[2]!)) };
      case "str.at":
        return { k: "str", v: this.substr(this.str(a[0]!), this.int(a[1]!), konst(1n)) };
      case "str.to_code": {
        const s = this.str(a[0]!);
        return { k: "int", v: iteInt(cmp("=", s.len, konst(1n)), charInt(s.at(0)), konst(-1n)) };
      }
      case "str.from_code": {
        const n = this.int(a[0]!);
        if (n.hi > 0xffffn) return unsupported("str.from_code beyond the BMP");
        const ok = cmp("bvsle", konst(0n), n);
        const c = `((_ extract 15 0) ${ext(n, Math.max(n.w, CHAR_W))})`;
        return { k: "str", v: this.derived(iteInt(ok, konst(1n), konst(0n)), 1, () => c) };
      }
      case "str.indexof":
        return { k: "int", v: this.indexOf(this.str(a[0]!), this.str(a[1]!), this.int(a[2]!)) };
      case "str.contains":
        return { k: "bool", t: this.contains(this.str(a[0]!), this.str(a[1]!)) };
      case "str.prefixof": {
        const t = this.str(a[0]!);
        const s = this.str(a[1]!);
        return { k: "bool", t: this.occursAt(s, t, 0) };
      }
      case "str.suffixof":
        return { k: "bool", t: this.suffixOf(this.str(a[0]!), this.str(a[1]!)) };
      case "str.<":
      case "str.<=":
        return { k: "bool", t: this.strLess(this.str(a[0]!), this.str(a[1]!), h === "str.<=") };
      case "str.in_re":
        return { k: "bool", t: this.inRe(this.str(a[0]!), a[1]!) };
      case "str.from_int":
        return { k: "str", v: this.fromInt(this.int(a[0]!)) };
      case "str.to_int":
        return { k: "int", v: this.toInt(this.str(a[0]!)) };
      case "seq.map":
        return { k: "str", v: this.map(a[0]!, this.str(a[1]!)) };
      // characters, inside seq.map lambdas
      case "char.<=":
        return { k: "bool", t: `(bvule ${this.char(a[0]!)} ${this.char(a[1]!)})` };
      case "char.to_bv":
        return { k: "bool", t: unsupported("char.to_bv outside its pattern") };
      default:
        return unsupported(`operator ${h}`);
    }
  }

  divMod(op: "div" | "mod", x: IntT, d: IntT): IntT {
    // SMT-LIB div/mod are Euclidean: the remainder is never negative
    const w = Math.max(x.w, d.w) + 1;
    const X = ext(x, w);
    const D = ext(d, w);
    const q0 = `(bvsdiv ${X} ${D})`;
    const r0 = `(bvsrem ${X} ${D})`;
    const neg = `(bvslt ${r0} ${bvLit(0n, w)})`;
    const dPos = `(bvslt ${bvLit(0n, w)} ${D})`;
    const m = maxB(d.hi < 0n ? -d.hi : d.hi, d.lo < 0n ? -d.lo : d.lo);
    if (op === "mod") {
      const t = ite(neg, ite(dPos, `(bvadd ${r0} ${D})`, `(bvsub ${r0} ${D})`), r0);
      return this.nameInt({ t, w, lo: 0n, hi: m > 0n ? m - 1n : 0n });
    }
    const t = ite(neg, ite(dPos, `(bvsub ${q0} ${bvLit(1n, w)})`, `(bvadd ${q0} ${bvLit(1n, w)})`), q0);
    const ax = maxB(x.hi < 0n ? -x.hi : x.hi, x.lo < 0n ? -x.lo : x.lo) + 1n;
    return this.nameInt({ t, w, lo: -ax, hi: ax });
  }

  /** (seq.map (lambda ((c Unicode)) body) s), code unit by code unit */
  map(f: SExpr, s: StrT): StrT {
    if (!Array.isArray(f) || f[0] !== "lambda" || !Array.isArray(f[1]) || f[1].length !== 1) return unsupported("seq.map function");
    const param = f[1][0];
    if (!Array.isArray(param) || typeof param[0] !== "string") return unsupported("seq.map parameter");
    const pname = param[0];
    return this.strOnce(`map ${s.id} ${JSON.stringify(f)}`, () => this.mapped(pname, f[2]!, s));
  }

  mapped(pname: string, body: SExpr, s: StrT): StrT {
    return this.derived(s.len, s.max, (k) => {
      const prev = this.env.get(pname);
      this.env.set(pname, { k: "bool", t: `char:${s.at(k)}` });
      try {
        return this.char(body);
      } finally {
        if (prev) this.env.set(pname, prev);
        else this.env.delete(pname);
      }
    });
  }

  /** a character-valued term inside a seq.map lambda, as a 16-bit code unit */
  char(e: SExpr): string {
    if (typeof e === "string") {
      const v = this.env.get(e);
      if (v?.k === "bool" && v.t.startsWith("char:")) return v.t.slice(5);
      return unsupported(`character ${e}`);
    }
    const [h, ...a] = e;
    // (_ Char N): an indexed identifier, so the list itself starts with "_"
    if (h === "_" && a[0] === "Char") {
      const n = Number(a[1]);
      return n <= 0xffff ? charLit(n) : unsupported("character outside the BMP");
    }
    if (h === "ite") return ite(this.bool(a[0]!), this.char(a[1]!), this.char(a[2]!));
    if (h === "char.from_bv") {
      // (char.from_bv (op (char.to_bv c) (_ bvN 18)))
      const inner = a[0]!;
      if (Array.isArray(inner) && (inner[0] === "bvadd" || inner[0] === "bvsub") && Array.isArray(inner[1]) && inner[1][0] === "char.to_bv") {
        const c = this.char(inner[1][1]!);
        const k = inner[2];
        if (Array.isArray(k) && k[0] === "_" && typeof k[1] === "string" && k[1].startsWith("bv")) {
          return `(${inner[0]} ${c} ${charLit(Number(k[1].slice(2)) & 0xffff)})`;
        }
      }
    }
    return unsupported(`character term ${h}`);
  }

  atom(e: string): Value {
    if (e === "true" || e === "false") return { k: "bool", t: e };
    if (/^\d+$/.test(e)) return { k: "int", v: konst(BigInt(e)) };
    if (e.startsWith('"')) return { k: "str", v: this.literal(strLit(e)) };
    const env = this.env.get(e);
    if (env) return env;
    const v = this.vars.get(e);
    if (v) {
      if (v.sort === "Bool") return { k: "bool", t: e };
      if (v.sort === "Int") return { k: "int", v: { t: e, w: bitsFor(v.lo!, v.hi!), lo: v.lo!, hi: v.hi! } };
      let s = this.strs.get(e);
      if (!s) {
        s = this.strVar(v);
        this.strs.set(e, s);
      }
      return { k: "str", v: s };
    }
    const f = this.funs.get(e);
    if (f !== undefined) {
      let r = this.funMemo.get(e);
      if (!r) {
        r = this.term(f);
        if (r.k === "bool") r = { k: "bool", t: this.define(r.t, "Bool") };
        else if (r.k === "int") r = { k: "int", v: this.nameInt(r.v) };
        this.funMemo.set(e, r);
      }
      return r;
    }
    if (/^-?\d+\.\d+$/.test(e)) return unsupported("real literal");
    return unsupported(`symbol ${e}`);
  }

  bool(e: SExpr): string {
    const v = this.term(e);
    return v.k === "bool" ? v.t : unsupported("expected a Bool");
  }
  int(e: SExpr): IntT {
    const v = this.term(e);
    return v.k === "int" ? v.v : unsupported("expected an Int");
  }
  str(e: SExpr): StrT {
    const v = this.term(e);
    return v.k === "str" ? v.v : unsupported("expected a String");
  }
}

/** the length every value has at least (0 when the bounds contradict: the assertions say so) */
const minLen = (v: VarInfo) => (v.min !== undefined && v.min <= v.max! ? v.min : 0);

const bare = (v: string) => (v.startsWith("|") ? v.slice(1, -1) : v);
const lenName = (v: string) => `|${bare(v)}#len|`;
const charName = (v: string, k: number) => `|${bare(v)}#${k}|`;

// ---- bounds ----------------------------------------------------------------

const NEGATED: Record<string, string> = { "<": ">=", "<=": ">", ">": "<=", ">=": "<" };

/**
 * Variable bounds stated by top-level assertions (conjunctions included).
 * Returns, per variable, the indexes of the assertions that bounded it: the
 * encoding relies on them, so they belong to every unsat core that mentions
 * the variable.
 */
function collectBounds(vars: Map<string, VarInfo>, asserts: SExpr[]): Map<string, Set<number>> {
  const used = new Map<string, Set<number>>();
  let cur = -1;
  const note = (v: VarInfo) => {
    let s = used.get(v.name);
    if (!s) used.set(v.name, (s = new Set()));
    s.add(cur);
  };
  const num = (e: SExpr): bigint | undefined => {
    if (typeof e === "string") return /^\d+$/.test(e) ? BigInt(e) : undefined;
    if (e[0] === "-" && e.length === 2) {
      const x = num(e[1]!);
      return x === undefined ? undefined : -x;
    }
    return undefined;
  };
  const isVar = (e: SExpr, sort: string) => typeof e === "string" && vars.get(e)?.sort === sort;
  const upper = (v: VarInfo, x: bigint) => {
    if (v.hi === undefined || x < v.hi) (v.hi = x), note(v);
  };
  const lower = (v: VarInfo, x: bigint) => {
    if (v.lo === undefined || x > v.lo) (v.lo = x), note(v);
  };
  const atLeast = (v: VarInfo, x: bigint) => {
    if (Number(x) > (v.min ?? 0)) (v.min = Number(x)), note(v);
  };
  const visit = (e: SExpr): void => {
    if (typeof e === "string") return;
    const [h, x, y] = e;
    if (h === "and") return e.slice(1).forEach(visit);
    if (h === "or") {
      // a literal union over one variable: (or (= v 1) (= v 2) ...)
      let v: VarInfo | undefined;
      const vals: bigint[] = [];
      for (const d of e.slice(1)) {
        if (!Array.isArray(d) || d[0] !== "=" || !isVar(d[1]!, "Int")) return;
        const n = num(d[2]!);
        const dv = vars.get(d[1] as string)!;
        if (n === undefined || (v && v !== dv)) return;
        v = dv;
        vals.push(n);
      }
      if (v && vals.length) (lower(v, minB(...vals)), upper(v, maxB(...vals)));
      return;
    }
    if (h === "not" && Array.isArray(x) && typeof x[0] === "string" && NEGATED[x[0]]) return visit([NEGATED[x[0]]!, ...x.slice(1)]);
    if (h === "<=" || h === "<" || h === ">=" || h === ">") {
      const strict = h === "<" || h === ">" ? 1n : 0n;
      // normalize to a <= b
      const [a, b] = h === "<=" || h === "<" ? [x!, y!] : [y!, x!];
      // (<= (str.len s) n)
      if (Array.isArray(a) && a[0] === "str.len" && isVar(a[1]!, "String")) {
        const n = num(b);
        const v = vars.get(a[1] as string)!;
        if (n !== undefined && (v.max === undefined || Number(n - strict) < v.max)) (v.max = Math.max(0, Number(n - strict))), note(v);
        return;
      }
      // (<= n (str.len s))
      if (Array.isArray(b) && b[0] === "str.len" && isVar(b[1]!, "String")) {
        const n = num(a);
        if (n !== undefined) atLeast(vars.get(b[1] as string)!, n + strict);
        return;
      }
      if (isVar(a, "Int")) {
        const n = num(b);
        if (n !== undefined) upper(vars.get(a as string)!, n - strict);
      }
      if (isVar(b, "Int")) {
        const n = num(a);
        if (n !== undefined) lower(vars.get(b as string)!, n + strict);
      }
      return;
    }
    if (h === "=" && Array.isArray(x) && x[0] === "str.len" && isVar(x[1]!, "String")) {
      const n = num(y!);
      const v = vars.get(x[1] as string)!;
      if (n === undefined || n < 0n) return;
      atLeast(v, n);
      if (v.max === undefined || Number(n) < v.max) (v.max = Number(n)), note(v);
      return;
    }
    if (h === "=" && isVar(x!, "Int")) {
      const n = num(y!);
      const v = vars.get(x as string)!;
      if (n !== undefined) (lower(v, n), upper(v, n));
    }
  };
  asserts.forEach((a, i) => {
    cur = i;
    visit(a);
  });
  return used;
}

// ---- queries ---------------------------------------------------------------

export interface BvQuery {
  declarations: string[];
  layers: string[][];
  vars: string[];
  /** results in the original vocabulary: models by original name, cores as original assertions */
  decode(results: SolveResult[]): SolveResult[];
}

/** auxiliary Int constants (e.g. a lastIndexOf position) range over string positions */
const AUX_INT = /^\|\$a/;

/**
 * Encodes a query (declarations: declare-const and define-fun lines; layers
 * of assertions) as QF_BV. `vars` are the names whose values are wanted.
 * With `prefix`, in the open-tail form of proveBv: strings need no bound, and
 * only unsat means anything. Throws BvUnsupported when some part has no
 * encoding, or the encoding would be too large (see MAX_ENCODING).
 */
export function encodeBv(declarations: string[], layers: string[][], vars: string[], opts: { prefix?: number } = {}): BvQuery {
  const open = opts.prefix !== undefined;
  const enc = new Encoder(opts.prefix);
  for (const d of declarations) {
    const [e] = parseSExprs(d);
    if (!Array.isArray(e)) return unsupported("declaration");
    if (e[0] === "declare-const") {
      const name = e[1] as string;
      const sort = e[2];
      if (sort !== "String" && sort !== "Int" && sort !== "Bool") return unsupported(`sort ${JSON.stringify(sort)}`);
      enc.vars.set(name, { name, sort });
    } else if (e[0] === "define-fun") {
      if (!Array.isArray(e[2]) || e[2].length) return unsupported("define-fun with parameters");
      enc.funs.set(e[1] as string, e[4]!);
    } else if (e[0] === "assert") {
      return unsupported("assertion among declarations");
    } else return unsupported(`declaration ${e[0]}`);
  }
  const parsed = layers.map((l) => l.map((a) => parseSExprs(a)[0]!));
  // bounds come from the first layer: later ones are not in force for it
  const sources = collectBounds(enc.vars, parsed[0] ?? []);
  const funText = new Map<string, string>();
  for (const d of declarations) {
    const m = /^\(define-fun (\|[^|]*\|)/.exec(d);
    if (m) funText.set(m[1]!, d);
  }
  /** variables an assertion mentions, through define-funs */
  const mentioned = (texts: string[]): Set<string> => {
    const out = new Set<string>();
    const seen = new Set<string>();
    const scan = (t: string) => {
      for (const m of t.matchAll(/\|[^|]*\|/g)) {
        if (seen.has(m[0])) continue;
        seen.add(m[0]);
        if (enc.vars.has(m[0])) out.add(m[0]);
        const f = funText.get(m[0]);
        if (f) scan(f);
      }
    };
    texts.forEach(scan);
    return out;
  };
  // positions in any string the query builds stay below this
  // (an open string is shorter than MAX_LEN, as is any string built of them)
  if (open) for (const v of enc.vars.values()) if (v.sort === "String") v.max = Math.min(v.max ?? MAX_LEN, MAX_LEN);
  const total = [...enc.vars.values()].reduce((a, v) => a + (v.sort === "String" ? (v.max ?? 0) : 0), 0);
  const strMax = (open ? Math.max(total, 4 * MAX_LEN) : total) + 4096;
  for (const v of enc.vars.values()) {
    if (v.sort === "String" && v.max === undefined) return unsupported(`no length bound for ${v.name}`);
    if (v.sort === "Int") {
      if (AUX_INT.test(v.name)) {
        v.lo ??= -1n;
        v.hi ??= BigInt(strMax);
      }
      if (v.lo === undefined || v.hi === undefined) return unsupported(`no range for ${v.name}`);
    }
  }
  const encLayers = parsed.map((l) => l.map((a) => enc.bool(a)));

  const decls: string[] = [];
  const getVars: string[] = [];
  for (const v of enc.vars.values()) {
    if (v.sort === "Bool") decls.push(`(declare-const ${v.name} Bool)`);
    else if (v.sort === "Int") {
      const w = bitsFor(v.lo!, v.hi!);
      decls.push(`(declare-const ${v.name} (_ BitVec ${w}))`);
      // the stated range (also asserted, as named constraints)
      decls.push(`(assert (and (bvsle ${bvLit(v.lo!, w)} ${v.name}) (bvsle ${v.name} ${bvLit(v.hi!, w)})))`);
    } else {
      const lw = bitsFor(0n, BigInt(v.max!));
      decls.push(`(declare-const ${lenName(v.name)} (_ BitVec ${lw}))`);
      decls.push(`(assert (and (bvsle ${bvLit(BigInt(minLen(v)), lw)} ${lenName(v.name)}) (bvsle ${lenName(v.name)} ${bvLit(BigInt(v.max!), lw)})))`);
      for (let k = 0; k < enc.units(v); k++) decls.push(enc.spend(`(declare-const ${charName(v.name, k)} ${CHAR_SORT})`));
    }
  }
  for (const n of vars) {
    const v = enc.vars.get(n);
    if (!v) continue;
    if (v.sort === "String") getVars.push(lenName(n), ...Array.from({ length: enc.units(v) }, (_, k) => charName(n, k)));
    else getVars.push(n);
  }
  // one by one: spread arguments overflow the stack past some 100,000
  for (const line of enc.out) decls.push(line);

  // encoded assertion text -> originals, for the checks up to each layer
  // (cores come back as sent; when two originals encode alike, e.g. both to
  // "false", both go in: a larger core is still a core, as long as every
  // member was asserted when the layer was checked)
  const backs: Map<string, string[]>[] = [];
  layers.forEach((l, i) => {
    const back = new Map(backs[i - 1] ?? []);
    l.forEach((a, j) => {
      const k = encLayers[i]![j]!;
      back.set(k, [...(back.get(k) ?? []), a]);
    });
    backs.push(back);
  });

  return {
    declarations: decls,
    layers: encLayers,
    vars: getVars,
    decode(results) {
      return results.map((r, li) => {
        const back = backs[li]!;
        const out: SolveResult = { ...r, model: new Map() };
        // the bounds the encoding assumed for the core's variables are part
        // of the core (other variables' values do not matter to it)
        if (r.core) {
          const core = r.core.flatMap((c) => back.get(c) ?? [c]);
          const extra: string[] = [];
          // a bound assertion may mention further variables: to a fixpoint
          for (let vs = mentioned(core), done = new Set<string>(); ; ) {
            const fresh = [...vs].filter((v) => !done.has(v));
            if (!fresh.length) break;
            for (const v of fresh) {
              done.add(v);
              for (const i of sources.get(v) ?? []) extra.push(layers[0]![i]!);
            }
            vs = mentioned(extra);
          }
          out.core = [...new Set([...core, ...extra])];
        }
        if (r.status !== "sat") return out;
        for (const n of vars) {
          const v = enc.vars.get(n);
          if (!v) continue;
          if (v.sort !== "String") {
            const x = r.model.get(n);
            if (x !== undefined) out.model.set(n, x);
            continue;
          }
          const len = Number(r.model.get(lenName(n)) ?? 0);
          let s = "";
          for (let k = 0; k < len; k++) s += String.fromCharCode(Number(r.model.get(charName(n, k)) ?? 0) & 0xffff);
          out.model.set(n, s);
        }
        return out;
      });
    },
  };
}

/**
 * Checks a query through its bit-vector encoding on `solver`; results
 * as checkLayers would give them for the original query.
 */
export async function checkBv(
  solver: SmtSolver,
  declarations: string[],
  layers: string[][],
  vars: string[],
  opts: CheckOptions = {},
): Promise<SolveResult[]> {
  const q = encodeBv(declarations, layers, vars);
  return q.decode(await solver.checkLayers(q.declarations, q.layers, q.vars, { ...opts, logic: "QF_BV", incremental: q.layers.length > 1 }));
}

/**
 * Is a query unsat for strings of every length? Checks it with the first
 * `prefix` units of each string exact and the rest open (see the top), which
 * admits every real model and more: "unsat" is a proof, with its core as for
 * checkBv; anything else comes back "unknown".
 */
export async function proveBv(
  solver: SmtSolver,
  declarations: string[],
  assertions: string[],
  opts: CheckOptions & { prefix?: number } = {},
): Promise<SolveResult> {
  const { prefix = PREFIX, ...check } = opts;
  const q = encodeBv(declarations, [assertions], [], { prefix });
  const r = q.decode(await solver.checkLayers(q.declarations, q.layers, q.vars, { ...check, logic: "QF_BV", incremental: false }))[0]!;
  return r.status === "sat" ? { ...r, status: "unknown", model: new Map() } : r;
}
