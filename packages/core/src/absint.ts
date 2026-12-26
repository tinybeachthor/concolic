// Abstract evaluation of symbolic expressions: what a term can be when each
// input variable is only known to lie in an abstract value.
//
//   numbers   an interval, a congruence (x = rem mod `mod`) and optionally a
//             set of values (character codes)
//   booleans  true, false or either
//   strings   a sequence of parts, each with a length range and the characters
//             it may hold (position by position at its start)
//
// Semantics are those of the SMT-LIB text SmtTranslator emits for the Int sort
// (see evaluate.ts). Every result covers all the values the term can take:
// undefined, like any widening, says nothing, so whatever is decided here is
// decided for the real constraints.
//
// AbsEval runs forwards. Narrow runs backwards: from "this condition is
// taken" to what every variable must then be, which are necessary conditions
// only (the condition itself stays in the query). Narrow also keeps what
// conditions say about the characters of any string term, built ones included:
// a scanner reads a string character by character and then cuts out a token.
import { ALL_CHARS, DIGITS, equal, has, intersect, intersects, only, shift, single, subset, subtract, unite, type Ranges } from "./charset.ts";
import { regexMatchesAll, regexShape } from "./regex.ts";
import { SymKind, SymOp, toNumber, type SymNode, type SymNumber, type SymTrace } from "./sym.ts";

export interface Num {
  lo: number;
  hi: number;
  /** every value is `rem` modulo `mod` (mod 1: any integer) */
  mod: number;
  rem: number;
  /** when present, the values are also members */
  set?: Ranges;
}

export interface Part {
  /** length range */
  lo: number;
  hi: number;
  /** every character is a member */
  chars: Ranges;
  /** head[i], when present: the character at position i, if there is one */
  head: readonly Ranges[];
}

export type Str = readonly Part[];

export type Abs = { k: "num"; n: Num } | { k: "bool"; v: boolean | undefined } | { k: "str"; s: Str };

/** positions tracked one by one at the start of a part */
export const HEAD = 32;
/** parts beyond this are merged into one */
const MAX_PARTS = 24;
/** adjacent fixed parts are joined up to this length */
const MAX_FIXED = 128;
/** recursion limit: loops build long concatenations */
const MAX_DEPTH = 64;
/** past this magnitude bounds are dropped, so arithmetic on them stays exact */
const BIG = 2 ** 50;
const MAX_MOD = 2 ** 30;

// ---- numbers ---------------------------------------------------------------

const clampLo = (x: number) => (Math.abs(x) > BIG || Number.isNaN(x) ? -Infinity : x === 0 ? 0 : x);
const clampHi = (x: number) => (Math.abs(x) > BIG || Number.isNaN(x) ? Infinity : x === 0 ? 0 : x);
const mod = (x: number, m: number) => ((x % m) + m) % m;
function gcd(a: number, b: number): number {
  a = Math.abs(a);
  b = Math.abs(b);
  while (b) [a, b] = [b, a % b];
  return a;
}

export const TOP_NUM: Num = { lo: -Infinity, hi: Infinity, mod: 1, rem: 0 };

export function interval(lo: number, hi: number): Num {
  return { lo: clampLo(lo), hi: clampHi(hi), mod: 1, rem: 0 };
}

export function constant(x: number): Num {
  return interval(x, x);
}

export function exactNum(n: Num): number | undefined {
  return n.lo === n.hi && Number.isFinite(n.lo) ? n.lo : undefined;
}

/** the modulus of a value's congruence class; 0 for a single value */
function classOf(n: Num): [number, number] {
  const x = exactNum(n);
  return x !== undefined ? [0, x] : [n.mod, n.rem];
}

/**
 * Tightens the ends to members of the congruence class and the set; undefined
 * if nothing is left.
 */
export function normNum(n: Num): Num | undefined {
  let { lo, hi, set } = n;
  const { mod: m, rem } = n;
  // each pass can only move the ends inwards
  for (let pass = 0; pass < 4; pass++) {
    const from = lo;
    const to = hi;
    if (m > 1) {
      if (Number.isFinite(lo)) lo += mod(rem - lo, m);
      if (Number.isFinite(hi)) hi -= mod(hi - rem, m);
    }
    if (set) {
      const inside = intersect(set, [[Number.isFinite(lo) ? lo : -BIG, Number.isFinite(hi) ? hi : BIG]]);
      if (!inside.length) return undefined;
      set = inside;
      lo = Math.max(lo, inside[0]![0]);
      hi = Math.min(hi, inside[inside.length - 1]![1]);
    }
    if (lo > hi) return undefined;
    if (lo === from && hi === to) break;
  }
  return { lo, hi, mod: m, rem: m > 1 ? mod(rem, m) : 0, ...(set ? { set } : {}) };
}

export function meetNum(a: Num, b: Num): Num | undefined {
  let m = a.mod;
  let rem = a.rem;
  if (b.mod > 1) {
    if (a.mod > 1 && mod(a.rem - b.rem, gcd(a.mod, b.mod)) !== 0) return undefined;
    // either class covers the meet: keep the finer one
    if (b.mod > a.mod) [m, rem] = [b.mod, b.rem];
  }
  const set = a.set && b.set ? intersect(a.set, b.set) : (a.set ?? b.set);
  if (set && !set.length) return undefined;
  return normNum({ lo: Math.max(a.lo, b.lo), hi: Math.min(a.hi, b.hi), mod: m, rem, ...(set ? { set } : {}) });
}

export function joinNum(a: Num, b: Num): Num {
  const [ma, ra] = classOf(a);
  const [mb, rb] = classOf(b);
  const m = gcd(gcd(ma, mb), ra - rb);
  const set = a.set && b.set ? unite(a.set, b.set) : undefined;
  const k = m > 1 && m <= MAX_MOD ? m : 1;
  return { lo: Math.min(a.lo, b.lo), hi: Math.max(a.hi, b.hi), mod: k, rem: k > 1 ? mod(ra, k) : 0, ...(set ? { set } : {}) };
}

function withClass(lo: number, hi: number, m: number, rem: number): Num {
  const k = m > 1 && m <= MAX_MOD && Number.isSafeInteger(rem) ? m : 1;
  return { lo: clampLo(lo), hi: clampHi(hi), mod: k, rem: k > 1 ? mod(rem, k) : 0 };
}

export function addNum(a: Num, b: Num): Num {
  const [ma, ra] = classOf(a);
  const [mb, rb] = classOf(b);
  return withClass(a.lo + b.lo, a.hi + b.hi, gcd(ma, mb), ra + rb);
}

export function negNum(a: Num): Num {
  return withClass(-a.hi, -a.lo, a.mod, -a.rem);
}

export const subNum = (a: Num, b: Num) => addNum(a, negNum(b));

export function mulNum(a: Num, b: Num): Num {
  const times = (x: number, y: number) => (x === 0 || y === 0 ? 0 : x * y);
  const c = [times(a.lo, b.lo), times(a.lo, b.hi), times(a.hi, b.lo), times(a.hi, b.hi)];
  const [ma, ra] = classOf(a);
  const [mb, rb] = classOf(b);
  return withClass(Math.min(...c), Math.max(...c), gcd(gcd(ma * mb, ma * rb), mb * ra), ra * rb);
}

/** JS %: the sign of the dividend; undefined unless the divisor is a nonzero constant */
function remNum(x: Num, y: Num): Num | undefined {
  const d = exactNum(y);
  if (d === undefined || d === 0) return undefined;
  const k = Math.abs(d);
  const v = exactNum(x);
  if (v !== undefined) return constant(v % k);
  if (x.lo >= 0 && x.hi < k) return x;
  const lo = x.lo >= 0 ? 0 : Math.max(x.lo, 1 - k);
  const hi = x.hi <= 0 ? 0 : Math.min(x.hi, k - 1);
  // a known residue mod a multiple of k fixes the result of a non-negative x
  if (x.lo >= 0 && x.mod > 1 && x.mod % k === 0) return constant(x.rem % k);
  return interval(lo, hi);
}

export function containsNum(n: Num, x: number): boolean {
  return x >= n.lo && x <= n.hi && (n.mod <= 1 || mod(x - n.rem, n.mod) === 0) && (!n.set || has(n.set, x));
}

/** truth of a < b + off */
function less(a: Num, b: Num, off: 0 | 1): boolean | undefined {
  if (a.hi < b.lo + off) return true;
  if (a.lo >= b.hi + off) return false;
  return undefined;
}

function equalNum(a: Num, b: Num): boolean | undefined {
  if (a.hi < b.lo || b.hi < a.lo) return false;
  const x = exactNum(a);
  const y = exactNum(b);
  if (x !== undefined) return y !== undefined ? x === y : containsNum(b, x) ? undefined : false;
  if (y !== undefined) return containsNum(a, y) ? undefined : false;
  const g = gcd(a.mod, b.mod);
  if (g > 1 && mod(a.rem - b.rem, g) !== 0) return false;
  if (a.set && b.set && !intersects(a.set, b.set)) return false;
  return undefined;
}

// ---- strings ---------------------------------------------------------------

export const TOP_PART: Part = { lo: 0, hi: Infinity, chars: ALL_CHARS, head: [] };
export const topStr: Str = [TOP_PART];

export function literalStr(s: string): Str {
  if (!s) return [];
  const head: Ranges[] = [];
  for (let i = 0; i < Math.min(s.length, HEAD); i++) head.push(single(s.charCodeAt(i)));
  const codes = new Set<number>();
  for (let i = 0; i < s.length; i++) codes.add(s.charCodeAt(i));
  const chars = unite(...[...codes].map((c) => single(c)), []);
  if (s.length <= MAX_FIXED) for (let i = HEAD; i < s.length; i++) head.push(single(s.charCodeAt(i)));
  return [{ lo: s.length, hi: s.length, chars, head }];
}

export function lenOf(s: Str): Num {
  let lo = 0;
  let hi = 0;
  for (const p of s) {
    lo += p.lo;
    hi += p.hi;
  }
  return interval(lo, hi);
}

/** every character the string may hold */
export function charsOf(s: Str): Ranges {
  return unite(...s.filter((p) => p.hi > 0).map((p) => p.chars), []);
}

const headAt = (p: Part, i: number): Ranges => p.head[i] ?? p.chars;

/** the characters that may stand at some position in [from, to] */
export function charsAt(s: Str, from: number, to: number = from): Ranges {
  const sets: Ranges[] = [];
  let min = 0; // the earliest and latest start of the part
  let max = 0;
  for (const p of s) {
    if (min > to) break;
    if (p.hi > 0) {
      const a = Math.max(0, from - max);
      const b = Math.min(p.hi - 1, to - min);
      if (a <= b) {
        if (b < p.head.length) for (let i = a; i <= b; i++) sets.push(p.head[i]!);
        else sets.push(p.chars);
      }
    }
    min += p.lo;
    max += p.hi;
  }
  return sets.length ? unite(...sets) : [];
}

/** the string's value, if it has only one */
export function exactStr(s: Str): string | undefined {
  let out = "";
  for (const p of s) {
    if (p.lo !== p.hi || p.head.length < p.lo) return undefined;
    for (let i = 0; i < p.lo; i++) {
      const c = only(p.head[i]!);
      if (c === undefined) return undefined;
      out += String.fromCharCode(c);
    }
  }
  return out;
}

const fixed = (p: Part) => p.lo === p.hi && p.head.length >= p.lo;

export function concatStr(...strs: Str[]): Str {
  const out: Part[] = [];
  for (const s of strs) {
    for (const p of s) {
      if (p.hi === 0) continue;
      const last = out[out.length - 1];
      if (last && fixed(last) && fixed(p) && last.hi + p.hi <= MAX_FIXED) {
        const head = [...last.head.slice(0, last.hi), ...p.head.slice(0, p.hi)];
        out[out.length - 1] = { lo: last.lo + p.lo, hi: last.hi + p.hi, chars: unite(last.chars, p.chars), head };
      } else out.push(p);
    }
  }
  if (out.length > MAX_PARTS) {
    const rest = out.splice(MAX_PARTS - 1);
    const len = lenOf(rest);
    out.push({ lo: len.lo, hi: len.hi, chars: charsOf(rest), head: [] });
  }
  return out;
}

/** the string without its first k characters (nothing if it is shorter) */
function dropFront(s: Str, k: number): Str {
  const out = [...s];
  let left = k;
  while (left > 0 && out.length) {
    const p = out[0]!;
    if (p.lo === p.hi && p.lo <= left) {
      left -= p.lo;
      out.shift();
    } else if (p.lo >= left) {
      const head = p.head.slice(left);
      out[0] = { lo: p.lo - left, hi: p.hi - left, chars: p.chars, head };
      left = 0;
    } else {
      // how much of the later parts goes is unknown
      const len = lenOf(out);
      return [{ lo: Math.max(0, len.lo - left), hi: Math.max(0, len.hi - left), chars: charsOf(out), head: [] }];
    }
  }
  return out;
}

/** the characters of s from position k on, at most `len.hi` of them */
function takeFront(s: Str, len: Num): Str {
  const out: Part[] = [];
  let taken = 0;
  for (let i = 0; i < s.length; i++) {
    const p = s[i]!;
    if (p.lo === p.hi && taken + p.hi <= len.lo) {
      out.push(p);
      taken += p.hi;
      continue;
    }
    if (len.lo === len.hi && p.lo >= len.lo - taken) {
      // the cut falls inside the part's guaranteed characters
      const n = len.lo - taken;
      if (n > 0) out.push({ lo: n, hi: n, chars: p.chars, head: p.head.slice(0, n) });
      return out;
    }
    const rest = s.slice(i);
    const lo = Math.max(0, len.lo - taken);
    const hi = Math.max(0, len.hi - taken);
    // the head still describes the first characters
    out.push({ lo, hi, chars: charsOf(rest), head: p.head.slice(0, Math.min(hi, p.lo)) });
    return out;
  }
  return out;
}

/** (str.substr s i n) */
function substrStr(s: Str, i: Num, n: Num): Str {
  const len = lenOf(s);
  if (i.hi < 0 || n.hi <= 0 || i.lo >= len.hi) return [];
  const from = Math.max(i.lo, 0);
  const hi = Math.min(n.hi, len.hi - from);
  const surely = i.lo >= 0 && i.hi < len.lo && n.lo > 0;
  const lo = surely ? Math.max(0, Math.min(n.lo, len.lo - i.hi)) : 0;
  const k = exactNum(i);
  if (k !== undefined && k >= 0 && k <= len.lo) return takeFront(dropFront(s, k), interval(lo, hi));
  if (!(hi > 0)) return [];
  return [{ lo, hi, chars: charsAt(s, from, Math.min(i.hi + hi - 1, len.hi - 1, BIG)), head: [] }];
}

/** may `t` start at position `at` of s (false: it certainly does not) */
function mayStart(s: Str, t: string, at: number): boolean {
  if (at + t.length > lenOf(s).hi) return false;
  for (let j = 0; j < Math.min(t.length, HEAD); j++) if (!has(charsAt(s, at + j), t.charCodeAt(j))) return false;
  return true;
}

/**
 * Where `t` certainly occurs: the position ranges of matches that are fixed
 * relative to one part's start, so some position in each range holds `t`.
 */
function certainMatches(s: Str, t: string): { min: number; max: number }[] {
  const out: { min: number; max: number }[] = [];
  let min = 0;
  let max = 0;
  for (const p of s) {
    const sure = Math.min(p.lo, p.head.length);
    for (let i = 0; i + t.length <= sure; i++) {
      let j = 0;
      while (j < t.length && only(p.head[i + j]!) === t.charCodeAt(j)) j++;
      if (j === t.length) out.push({ min: min + i, max: max + i });
    }
    min += p.lo;
    max += p.hi;
  }
  return out;
}

/** the first position >= from where `t` may start, or undefined if nowhere */
function firstPossible(s: Str, t: string, from: number): number | undefined {
  const len = lenOf(s);
  if (from + t.length > len.hi) return undefined;
  if (!t) return from;
  const all = charsOf(s);
  for (let j = 0; j < t.length; j++) if (!has(all, t.charCodeAt(j))) return undefined;
  const limit = from + 4 * HEAD;
  for (let at = from; at + t.length <= len.hi; at++) {
    // further positions are not examined
    if (at >= limit || mayStart(s, t, at)) return at;
  }
  return undefined;
}

/** str.contains */
function containsStr(s: Str, t: Str): boolean | undefined {
  const needle = exactStr(t);
  const len = lenOf(s);
  if (lenOf(t).lo > len.hi) return false;
  if (needle === undefined) return exactStr(t) === "" ? true : undefined;
  if (!needle || certainMatches(s, needle).length) return true;
  return firstPossible(s, needle, 0) === undefined ? false : undefined;
}

/** str.indexof with a start clamped to 0 */
function indexOfStr(s: Str, t: Str, from: Num): Num {
  const len = lenOf(s);
  const start = interval(Math.max(from.lo, 0), Math.max(from.hi, 0));
  const top = interval(-1, len.hi);
  const needle = exactStr(t);
  if (start.lo > len.hi) return constant(-1);
  if (needle === undefined) return top;
  const at = exactNum(start);
  if (!needle) return at !== undefined && at <= len.lo ? constant(at) : top;
  const first = firstPossible(s, needle, start.lo);
  if (first === undefined) return constant(-1);
  // the earliest certain match at or after every possible start
  let last: number | undefined;
  for (const m of certainMatches(s, needle)) if (m.min >= start.hi) last = Math.min(last ?? Infinity, m.max);
  if (last !== undefined) return interval(first, last);
  // not found, or at a position that may start a match
  const latest = Math.max(first, Math.min(len.hi - needle.length, BIG));
  const set = unite(single(-1), [[first, latest]]);
  return { lo: -1, hi: clampHi(len.hi - needle.length), mod: 1, rem: 0, set };
}

const reversed = (s: string) => [...s].reverse().join("");

function startsStr(s: Str, t: Str): boolean | undefined {
  const prefix = exactStr(t);
  if (lenOf(t).lo > lenOf(s).hi) return false;
  if (prefix === undefined) return undefined;
  if (!prefix) return true;
  if (!mayStart(s, prefix, 0)) return false;
  return certainMatches(s, prefix).some((m) => m.max === 0) ? true : undefined;
}

/** s read backwards (variable-length parts keep only their character sets) */
function reverseStr(s: Str): Str {
  return [...s].reverse().map((p) => (fixed(p) ? { ...p, head: p.head.slice(0, p.lo).reverse() } : { ...p, head: [] }));
}

function endsStr(s: Str, t: Str): boolean | undefined {
  const suffix = exactStr(t);
  if (suffix === undefined) return lenOf(t).lo > lenOf(s).hi ? false : undefined;
  return startsStr(reverseStr(s), literalStr(reversed(suffix)));
}

function equalStr(x: Str, y: Str): boolean | undefined {
  const a = lenOf(x);
  const b = lenOf(y);
  if (a.hi < b.lo || b.hi < a.lo) return false;
  const ex = exactStr(x);
  const ey = exactStr(y);
  if (ex !== undefined && ey !== undefined) return ex === ey;
  const rx = reverseStr(x);
  const ry = reverseStr(y);
  // a position both certainly have, from the front or the back
  for (let i = 0; i < Math.min(HEAD, a.lo, b.lo); i++) {
    if (!intersects(charsAt(x, i), charsAt(y, i)) || !intersects(charsAt(rx, i), charsAt(ry, i))) return false;
  }
  // a literal side: its characters must be possible where they stand, and it
  // must have what the other side certainly holds
  for (const [lit, other] of [[ex, y], [ey, x]] as const) {
    if (lit === undefined) continue;
    if (lit.length <= HEAD && !mayStart(other, lit, 0)) return false;
    const all = charsOf(literalStr(lit));
    for (const p of other) if (p.lo > 0 && !intersects(p.chars, all)) return false;
  }
  return undefined;
}

function mapCase(s: Str, lower: boolean): Str {
  const [from, d] = lower ? [[[65, 90]] as Ranges, 32] : [[[97, 122]] as Ranges, -32];
  const map = (r: Ranges) => unite(subtract(r, from), shift(intersect(r, from), d));
  return s.map((p) => ({ lo: p.lo, hi: p.hi, chars: map(p.chars), head: p.head.map(map) }));
}

/** the characters that map into `r` */
function unmapCase(r: Ranges, lower: boolean): Ranges {
  const [from, to, d] = lower ? [[[65, 90]] as Ranges, [[97, 122]] as Ranges, -32] : [[[97, 122]] as Ranges, [[65, 90]] as Ranges, 32];
  return unite(subtract(r, from), shift(intersect(r, to), d));
}

/** str.from_int, with a sign for negative numbers (SmtTranslator.toStr) */
function numberStr(n: Num): Str {
  const x = exactNum(n);
  if (x !== undefined) return literalStr(BigInt(x).toString());
  const digits = (v: number) => (Number.isFinite(v) ? BigInt(Math.abs(v)).toString().length : Infinity);
  if (n.lo >= 0) return [{ lo: digits(n.lo), hi: digits(n.hi), chars: DIGITS, head: [] }];
  const hi = Math.max(digits(n.hi) + (n.hi < 0 ? 1 : 0), digits(n.lo) + 1);
  return [{ lo: 1, hi, chars: unite(DIGITS, single(45)), head: [] }];
}

/** str.to_int */
function stringNum(s: Str): Num {
  const len = lenOf(s);
  if (len.hi === 0) return constant(-1);
  for (const p of s) if (p.lo > 0 && !intersects(p.chars, DIGITS)) return constant(-1);
  const x = exactStr(s);
  if (x !== undefined) return /^[0-9]+$/.test(x) && x.length <= 15 ? constant(Number(x)) : /^[0-9]+$/.test(x) ? interval(0, Infinity) : constant(-1);
  return interval(-1, len.hi <= 15 ? 10 ** len.hi - 1 : Infinity);
}

function digitsOnly(s: Str): boolean | undefined {
  const len = lenOf(s);
  if (len.hi === 0) return false;
  for (const p of s) if (p.lo > 0 && !intersects(p.chars, DIGITS)) return false;
  return len.lo > 0 && subset(charsOf(s), DIGITS) ? true : undefined;
}

function regexTruth(s: Str, source: string, flags: number): boolean | undefined {
  const shape = regexShape(source, flags);
  if (!shape) return undefined;
  const len = lenOf(s);
  if (shape.kind === "search") {
    if (!intersects(charsOf(s), shape.chars)) return false;
    return shape.exact && s.some((p) => p.lo > 0 && subset(p.chars, shape.chars)) ? true : undefined;
  }
  if (len.hi < shape.min || len.lo > shape.max) return false;
  for (const p of s) if (p.lo > 0 && !intersects(p.chars, shape.chars)) return false;
  for (let i = 0; i < Math.min(HEAD, len.lo); i++) if (!intersects(charsAt(s, i), shape.chars)) return false;
  return shape.exact && len.lo >= shape.min && len.hi <= shape.max && subset(charsOf(s), shape.chars) ? true : undefined;
}

// ---- forward ---------------------------------------------------------------

/** string term -> position -> the codes conditions leave the character there */
export type CharFacts = ReadonlyMap<number, ReadonlyMap<number, Ranges>>;

const bool = (v: boolean | undefined): Abs => ({ k: "bool", v });
const num = (n: Num): Abs => ({ k: "num", n });
const str = (s: Str): Abs => ({ k: "str", s });

export function truthOf(a: Abs | undefined): boolean | undefined {
  if (!a) return undefined;
  if (a.k === "bool") return a.v;
  if (a.k === "num") return exactNum(a.n) === 0 ? false : containsNum(a.n, 0) ? undefined : true;
  const len = lenOf(a.s);
  return len.hi === 0 ? false : len.lo > 0 ? true : undefined;
}

/** a number, or a boolean as 0/1; undefined for anything else */
function asNum(a: Abs | undefined): Num | undefined {
  if (!a) return undefined;
  if (a.k === "num") return a.n;
  if (a.k === "str") return undefined;
  return a.v === undefined ? interval(0, 1) : constant(Number(a.v));
}

function asStr(a: Abs | undefined): Str | undefined {
  if (!a) return undefined;
  if (a.k === "str") return a.s;
  if (a.k === "num") return numberStr(a.n);
  return a.v === undefined ? [{ lo: 4, hi: 5, chars: charsOf(literalStr("truefalse")), head: [] }] : literalStr(String(a.v));
}

const strOnly = (a: Abs | undefined): Str | undefined => (a?.k === "str" ? a.s : undefined);

const PAIRED = new Set<number>([SymOp.INDEXOF, SymOp.LASTINDEXOF, SymOp.SLICE, SymOp.SUBSTRING, SymOp.RETEST]);
const UNARY = new Set<number>([
  SymOp.NEG, SymOp.TONUM, SymOp.LNOT, SymOp.STRLEN, SymOp.ISDIGITS, SymOp.TOSTR, SymOp.STRTOINT, SymOp.PARSEINT,
  SymOp.FLOOR, SymOp.CEIL, SymOp.TRUNC, SymOp.ABS, SymOp.LOWER, SymOp.UPPER, SymOp.FROMCHARCODE,
]);
const BINARY = new Set<number>([
  SymOp.ADD, SymOp.SUB, SymOp.MUL, SymOp.MOD, SymOp.LT, SymOp.LE, SymOp.GT, SymOp.GE,
  SymOp.EQ, SymOp.NE, SymOp.SEQ, SymOp.SNE, SymOp.STRAT, SymOp.STRIDX, SymOp.AT, SymOp.CHARCODE, SymOp.INCLUDES,
  SymOp.STARTS, SymOp.ENDS, SymOp.MIN, SymOp.MAX,
]);

function operands(trace: SymTrace, op: number, a: number, b: number): number[] | undefined {
  if (op === SymOp.VAR || op === SymOp.NUM || op === SymOp.BOOL || op === SymOp.STR) return [];
  if (UNARY.has(op)) return [a];
  if (BINARY.has(op)) return [a, b];
  if (PAIRED.has(op)) {
    const pair = trace.nodes[b];
    return pair && pair[0] === SymOp.PAIR ? [a, pair[2], pair[3]] : undefined;
  }
  return undefined;
}

/** abstract values of one trace's nodes under one environment (memoized) */
export class AbsEval {
  #memo = new Map<number, Abs | undefined>();
  readonly trace: SymTrace;
  readonly env: (name: string) => Abs | undefined;
  readonly known: CharFacts | undefined;

  constructor(trace: SymTrace, env: (name: string) => Abs | undefined, known?: CharFacts) {
    this.trace = trace;
    this.env = env;
    this.known = known;
  }

  value(id: number): Abs | undefined {
    if (this.#memo.has(id)) return this.#memo.get(id);
    // iterative: loops build expression chains thousands of nodes deep
    const stack = [id];
    while (stack.length) {
      const n = stack[stack.length - 1]!;
      if (this.#memo.has(n)) {
        stack.pop();
        continue;
      }
      const node = this.trace.nodes[n];
      const args = node ? operands(this.trace, node[0], node[2], node[3]) : undefined;
      if (!node || !args) {
        this.#memo.set(n, undefined);
        stack.pop();
        continue;
      }
      let ready = true;
      for (const x of args) {
        if (this.#memo.has(x)) continue;
        stack.push(x);
        ready = false;
      }
      if (!ready) continue;
      stack.pop();
      this.#memo.set(n, this.#apply(node, args.map((x) => this.#memo.get(x))));
    }
    return this.#memo.get(id);
  }

  truth(id: number): boolean | undefined {
    return truthOf(this.value(id));
  }

  #apply(node: SymNode, v: (Abs | undefined)[]): Abs | undefined {
    const [op, kind, a, , c] = node;
    const [x, y, z] = v;
    switch (op) {
      case SymOp.VAR: {
        const decl = this.trace.vars[a];
        return decl ? this.env(decl.name) : undefined;
      }
      case SymOp.NUM: {
        const n = toNumber(c);
        return Number.isInteger(n) && Math.abs(n) <= BIG ? num(constant(n)) : undefined;
      }
      case SymOp.BOOL:
        return bool(!!toNumber(c));
      case SymOp.STR: {
        const s = this.trace.strs?.[toNumber(c as SymNumber)];
        return s === undefined ? undefined : str(literalStr(s));
      }
      case SymOp.ADD: {
        if (x?.k === "str" || y?.k === "str" || kind === SymKind.STR) {
          const l = asStr(x) ?? topStr;
          const r = asStr(y) ?? topStr;
          return str(concatStr(l, r));
        }
        const p = asNum(x);
        const q = asNum(y);
        return p && q ? num(addNum(p, q)) : undefined;
      }
      case SymOp.SUB:
      case SymOp.MUL:
      case SymOp.MOD:
      case SymOp.MIN:
      case SymOp.MAX: {
        const p = asNum(x);
        const q = asNum(y);
        if (!p || !q) return undefined;
        if (op === SymOp.SUB) return num(subNum(p, q));
        if (op === SymOp.MUL) return num(mulNum(p, q));
        if (op === SymOp.MOD) {
          const r = remNum(p, q);
          return r && num(r);
        }
        const f = op === SymOp.MIN ? Math.min : Math.max;
        return num(interval(f(p.lo, q.lo), f(p.hi, q.hi)));
      }
      case SymOp.NEG: {
        const p = asNum(x);
        return p && num(negNum(p));
      }
      case SymOp.TONUM: {
        const p = asNum(x);
        return p && num(p);
      }
      case SymOp.FLOOR:
      case SymOp.CEIL:
      case SymOp.TRUNC: {
        const p = asNum(x);
        return p && num(p);
      }
      case SymOp.ABS: {
        const p = asNum(x);
        if (!p) return undefined;
        const lo = p.lo >= 0 ? p.lo : p.hi <= 0 ? -p.hi : 0;
        return num(interval(lo, Math.max(Math.abs(p.lo), Math.abs(p.hi))));
      }
      case SymOp.LT:
      case SymOp.LE:
      case SymOp.GT:
      case SymOp.GE: {
        if (x?.k === "str" && y?.k === "str") {
          const l = exactStr(x.s);
          const r = exactStr(y.s);
          if (l === undefined || r === undefined) return bool(undefined);
          return bool(op === SymOp.LT ? l < r : op === SymOp.LE ? l <= r : op === SymOp.GT ? l > r : l >= r);
        }
        const p = asNum(x);
        const q = asNum(y);
        if (!p || !q) return bool(undefined);
        if (op === SymOp.LT) return bool(less(p, q, 0));
        if (op === SymOp.LE) return bool(less(p, q, 1));
        if (op === SymOp.GT) return bool(less(q, p, 0));
        return bool(less(q, p, 1));
      }
      case SymOp.EQ:
      case SymOp.NE:
      case SymOp.SEQ:
      case SymOp.SNE: {
        if (!x || !y) return bool(undefined);
        const strict = op === SymOp.SEQ || op === SymOp.SNE;
        let eq: boolean | undefined;
        if (x.k === "str" && y.k === "str") eq = equalStr(x.s, y.s);
        else if (x.k === "bool" && y.k === "bool") eq = x.v === undefined || y.v === undefined ? undefined : x.v === y.v;
        else if (strict && (x.k === "bool") !== (y.k === "bool")) eq = false;
        else if (strict && (x.k === "str") !== (y.k === "str")) eq = false;
        else {
          const p = asNum(x);
          const q = asNum(y);
          eq = p && q ? equalNum(p, q) : undefined;
        }
        return bool(eq === undefined ? undefined : op === SymOp.NE || op === SymOp.SNE ? !eq : eq);
      }
      case SymOp.LNOT: {
        const t = truthOf(x);
        return bool(t === undefined ? undefined : !t);
      }
      case SymOp.STRLEN: {
        const s = strOnly(x);
        return num(s ? lenOf(s) : interval(0, Infinity));
      }
      case SymOp.STRAT:
      case SymOp.STRIDX:
      case SymOp.AT:
      case SymOp.CHARCODE: {
        const s = strOnly(x);
        let i = asNum(y);
        let out: Str | undefined;
        if (s && i) {
          const len = lenOf(s);
          if (op === SymOp.AT && i.lo < 0) {
            // negative positions count from the end
            const k = exactNum(i);
            i = k !== undefined ? addNum(len, i) : interval(0, len.hi);
          }
          if (i.hi < 0 || i.lo >= len.hi) out = [];
          else {
            const chars = charsAt(s, Math.max(0, i.lo), Math.min(i.hi, len.hi - 1, BIG));
            const sure = i.lo >= 0 && i.hi < len.lo;
            out = chars.length ? [{ lo: sure ? 1 : 0, hi: 1, chars, head: [chars] }] : [];
          }
        }
        if (op !== SymOp.CHARCODE) return str(out ?? [{ lo: 0, hi: 1, chars: ALL_CHARS, head: [] }]);
        if (!out) return num({ ...interval(-1, ALL_CHARS[0]![1]) });
        const p = out[0];
        if (!p) return num(constant(-1));
        const codes = headAt(p, 0);
        const set = p.lo === 0 ? unite(single(-1), codes) : codes;
        return num({ lo: set[0]![0], hi: set[set.length - 1]![1], mod: 1, rem: 0, set });
      }
      case SymOp.ISDIGITS: {
        const s = strOnly(x);
        return bool(s && digitsOnly(s));
      }
      case SymOp.RETEST: {
        const s = strOnly(x);
        const pat = y?.k === "str" ? exactStr(y.s) : undefined;
        const flags = z?.k === "num" ? exactNum(z.n) : undefined;
        if (!s || pat === undefined || flags === undefined) return bool(undefined);
        return bool(regexTruth(s, pat, flags) ?? (this.#matches(a, pat, flags) ? true : undefined));
      }
      case SymOp.INDEXOF: {
        const from = asNum(z) ?? interval(0, Infinity);
        return num(indexOfStr(strOnly(x) ?? topStr, strOnly(y) ?? topStr, from));
      }
      case SymOp.LASTINDEXOF: {
        const s = strOnly(x) ?? topStr;
        const t = strOnly(y);
        if (t && containsStr(s, t) === false) return num(constant(-1));
        return num(interval(-1, lenOf(s).hi));
      }
      case SymOp.INCLUDES:
      case SymOp.STARTS:
      case SymOp.ENDS: {
        const s = strOnly(x);
        const t = strOnly(y);
        if (!s || !t) return bool(undefined);
        return bool(op === SymOp.INCLUDES ? containsStr(s, t) : op === SymOp.STARTS ? startsStr(s, t) : endsStr(s, t));
      }
      case SymOp.SLICE:
      case SymOp.SUBSTRING: {
        const s = strOnly(x);
        const p = asNum(y);
        const q = asNum(z);
        if (!s) return str(topStr);
        if (!p || !q) return str([{ lo: 0, hi: lenOf(s).hi, chars: charsOf(s), head: [] }]);
        const [i, j] = this.#bounds(op, lenOf(s), p, q);
        const [, , , pair] = node;
        const end = this.trace.nodes[this.trace.nodes[pair] ? (this.trace.nodes[pair] as SymNode)[3] : 0];
        // to the end of the same string: only the start matters
        if (end && end[0] === SymOp.STRLEN && end[2] === a) {
          const len = lenOf(s);
          return str(substrStr(s, i, interval(Math.max(0, len.lo - i.hi), len.hi - Math.max(0, i.lo))));
        }
        return str(substrStr(s, i, subNum(j, i)));
      }
      case SymOp.TOSTR: {
        const s = asStr(x);
        return s && str(s);
      }
      case SymOp.FROMCHARCODE: {
        // one character, with the number's code where that is a code unit
        const p = asNum(x);
        const inside = p !== undefined && p.lo >= 0 && p.hi <= 0xffff;
        const chars: Ranges = inside ? (p.set ?? [[p.lo, p.hi]]) : [[0, 0xffff]];
        // (of a code read past the end of a string: "")
        const read = this.trace.nodes[a];
        const least = !inside && read && read[0] === SymOp.CHARCODE ? 0 : 1;
        return str([{ lo: least, hi: 1, chars, head: [chars] }]);
      }
      case SymOp.STRTOINT:
      case SymOp.PARSEINT: {
        const s = strOnly(x);
        return num(s ? stringNum(s) : interval(-1, Infinity));
      }
      case SymOp.LOWER:
      case SymOp.UPPER: {
        const s = strOnly(x);
        return str(s ? mapCase(s, op === SymOp.LOWER) : topStr);
      }
      default:
        return undefined;
    }
  }

  /** whether the pattern matches whatever string term `id` turns out to be */
  #matches(id: number, source: string, flags: number): boolean {
    const n = this.#width(id, 0);
    return n !== undefined && n <= MAX_FIXED && regexMatchesAll(source, flags, this.#sets(id, 0, n, 0)) === true;
  }

  /** where a slice/substring starts in the string it cuts, if that is one place */
  #offset(node: SymNode): { start: number; end: number | undefined } | undefined {
    const pair = this.trace.nodes[node[3]];
    if (!pair) return undefined;
    const x = asNum(this.value(pair[2]));
    const y = asNum(this.value(pair[3]));
    const start = x && exactNum(x);
    if (start === undefined || start < 0) return undefined;
    // substring swaps ends that are out of order
    const rest = this.trace.nodes[pair[3]];
    const toEnd = !!rest && rest[0] === SymOp.STRLEN && rest[2] === node[2];
    if (node[0] === SymOp.SUBSTRING && !toEnd && !(y && y.lo >= start)) return undefined;
    return { start, end: y && exactNum(y) };
  }

  /** the string and position a one-character term reads, if it is one place */
  #read(node: SymNode): { of: number; at: number } | undefined {
    const [op, , a] = node;
    const code = op === SymOp.FROMCHARCODE ? this.trace.nodes[a] : undefined;
    const read = op === SymOp.STRAT || op === SymOp.STRIDX ? node : code && code[0] === SymOp.CHARCODE ? code : undefined;
    if (!read) return undefined;
    const i = asNum(this.value(read[3]));
    const at = i && exactNum(i);
    return at !== undefined && at >= 0 ? { of: read[2], at } : undefined;
  }

  /** string term `id` has at least `n` characters: a condition on the last says so */
  #reaches(id: number, n: number): boolean {
    const s = strOnly(this.value(id));
    return n === 0 || (!!s && lenOf(s).lo >= n) || !!this.known?.get(id)?.has(n - 1);
  }

  /** the length of string term `id`, if it has only one */
  #width(id: number, depth: number): number | undefined {
    const value = this.value(id);
    const s = asStr(value);
    const n = s && exactNum(lenOf(s));
    if (n !== undefined) return n;
    const node = this.trace.nodes[id];
    if (!node || depth >= MAX_DEPTH || value?.k !== "str") return undefined;
    const [op, , a, b] = node;
    if (op === SymOp.ADD) {
      const x = this.#width(a, depth + 1);
      const y = x === undefined ? undefined : this.#width(b, depth + 1);
      return x === undefined || y === undefined ? undefined : x + y;
    }
    if (op === SymOp.SLICE || op === SymOp.SUBSTRING) {
      const cut = this.#offset(node);
      if (cut?.end === undefined || cut.end < cut.start) return undefined;
      return cut.end === cut.start || this.#reaches(a, cut.end) ? cut.end - cut.start : undefined;
    }
    const read = this.#read(node);
    return read && this.#reaches(read.of, read.at + 1) ? 1 : undefined;
  }

  /**
   * What may stand at each position from `from` up to `to` of string term `id`,
   * which has them: looked for through concatenations and cuts, down to the
   * term a condition read.
   */
  #sets(id: number, from: number, to: number, depth: number): Ranges[] {
    const node = this.trace.nodes[id];
    let sets: Ranges[] | undefined;
    if (node && depth < MAX_DEPTH && this.value(id)?.k === "str") {
      const [op, , a, b] = node;
      if (op === SymOp.ADD) {
        const n = this.#width(a, depth + 1);
        if (n !== undefined) {
          sets = [
            ...(from < n ? this.#sets(a, from, Math.min(to, n), depth + 1) : []),
            ...(to > n ? this.#sets(b, Math.max(from - n, 0), to - n, depth + 1) : []),
          ];
        }
      } else if (op === SymOp.SLICE || op === SymOp.SUBSTRING) {
        const cut = this.#offset(node);
        if (cut) sets = this.#sets(a, cut.start + from, cut.start + to, depth + 1);
      } else {
        const read = this.#read(node);
        if (read) sets = this.#sets(read.of, read.at + from, read.at + to, depth + 1);
      }
    }
    if (!sets) {
      const s = asStr(this.value(id)) ?? topStr;
      sets = Array.from({ length: to - from }, (_, i) => charsAt(s, from + i));
    }
    const known = this.known?.get(id);
    return known ? sets.map((set, i) => (known.has(from + i) ? intersect(set, known.get(from + i)!) : set)) : sets;
  }

  /** slice/substring arguments as the start and end SmtTranslator computes */
  #bounds(op: number, len: Num, p: Num, q: Num): [Num, Num] {
    const least = (a: Num, b: Num) => interval(Math.min(a.lo, b.lo), Math.min(a.hi, b.hi));
    const most = (a: Num, b: Num) => interval(Math.max(a.lo, b.lo), Math.max(a.hi, b.hi));
    const zero = constant(0);
    if (op === SymOp.SLICE) {
      // negative indexes count from the end (clamped at 0)
      const norm = (v: Num) => {
        if (v.lo >= 0) return v;
        const fromEnd = most(addNum(len, v), zero);
        return v.hi < 0 ? fromEnd : joinNum(fromEnd, most(v, zero));
      };
      return [norm(p), norm(q)];
    }
    const clamp = (v: Num) => most(zero, least(v, len));
    const a = clamp(p);
    const b = clamp(q);
    return [least(a, b), most(a, b)];
  }
}

// ---- environments ------------------------------------------------------------

export function meetPart(a: Part, b: Part): Part | undefined {
  const chars = equal(a.chars, b.chars) ? a.chars : intersect(a.chars, b.chars);
  const lo = Math.max(a.lo, b.lo);
  let hi = Math.min(a.hi, b.hi);
  if (!chars.length) hi = 0;
  const head: Ranges[] = [];
  const n = Math.min(Math.max(a.head.length, b.head.length), hi, MAX_FIXED);
  for (let i = 0; i < n; i++) {
    const r = intersect(headAt(a, i), headAt(b, i));
    if (!r.length) {
      hi = i;
      break;
    }
    head.push(r);
  }
  return lo > hi ? undefined : { lo, hi, chars, head };
}

/** undefined if the two cannot both hold */
export function meetAbs(a: Abs, b: Abs): Abs | undefined {
  if (a.k === "num" && b.k === "num") {
    const n = meetNum(a.n, b.n);
    return n && num(n);
  }
  if (a.k === "bool" && b.k === "bool") {
    if (a.v !== undefined && b.v !== undefined && a.v !== b.v) return undefined;
    return bool(a.v ?? b.v);
  }
  if (a.k === "str" && b.k === "str") {
    const p = meetPart(a.s[0] ?? EMPTY_PART, b.s[0] ?? EMPTY_PART);
    return p && str([p]);
  }
  return a;
}

const EMPTY_PART: Part = { lo: 0, hi: 0, chars: [], head: [] };

function samePart(a: Part, b: Part): boolean {
  return (
    a.lo === b.lo && a.hi === b.hi && equal(a.chars, b.chars) && a.head.length === b.head.length && a.head.every((r, i) => equal(r, b.head[i]!))
  );
}

export function sameAbs(a: Abs, b: Abs): boolean {
  if (a.k === "num" && b.k === "num") {
    const x = a.n;
    const y = b.n;
    return x.lo === y.lo && x.hi === y.hi && x.mod === y.mod && x.rem === y.rem && (x.set === y.set || (!!x.set && !!y.set && equal(x.set, y.set)));
  }
  if (a.k === "bool" && b.k === "bool") return a.v === b.v;
  if (a.k === "str" && b.k === "str") return samePart(a.s[0] ?? EMPTY_PART, b.s[0] ?? EMPTY_PART);
  return false;
}

/** is the concrete value `v` one of `a`'s */
export function member(a: Abs, v: number | boolean | string): boolean {
  if (a.k === "bool") return typeof v === "boolean" && (a.v === undefined || a.v === v);
  if (a.k === "num") return typeof v === "number" && containsNum(a.n, v);
  if (typeof v !== "string") return false;
  const seen = new Set<string>();
  /** does v[from..] fit the parts from `i` on */
  const fit = (i: number, from: number): boolean => {
    if (i === a.s.length) return from === v.length;
    const key = `${i},${from}`;
    if (seen.has(key)) return false;
    seen.add(key);
    const p = a.s[i]!;
    for (let n = 0; n <= p.hi && from + n <= v.length; n++) {
      if (n >= p.lo && fit(i + 1, from + n)) return true;
      if (from + n >= v.length || n >= p.hi || !has(headAt(p, n), v.charCodeAt(from + n))) break;
    }
    return false;
  };
  return fit(0, 0);
}

// ---- backwards ---------------------------------------------------------------

/** thrown when the conditions assumed so far cannot all hold */
class Empty {}

/**
 * Narrows the variables' abstract values by what conditions say about them.
 * `vars` is updated in place; a variable missing from it is not narrowed.
 */
export class Narrow {
  readonly trace: SymTrace;
  readonly vars: Map<string, Abs>;
  /** variables narrowed by the last assume() */
  touched = new Set<string>();
  /** whether the last assume() learned something new about a character */
  noted = false;
  /** what the conditions assumed say about characters (see CharFacts) */
  #chars = new Map<number, Map<number, Ranges>>();
  #eval: AbsEval;

  constructor(trace: SymTrace, vars: Map<string, Abs>) {
    this.trace = trace;
    this.vars = vars;
    this.#eval = this.fresh();
  }

  fresh(): AbsEval {
    return new AbsEval(this.trace, (name) => this.vars.get(name), this.#chars);
  }

  /**
   * Starts a new round: forward values are recomputed (those of the last round
   * stay sound, being wider).
   */
  refresh(): void {
    this.#eval = this.fresh();
  }

  /** condition `node` is `want`; false if that contradicts what is known */
  assume(node: number, want: boolean): boolean {
    this.touched = new Set();
    this.noted = false;
    try {
      const t = this.#eval.truth(node);
      if (t !== undefined && t !== want) return false;
      this.#cond(node, want, 0);
      return true;
    } catch (e) {
      if (e instanceof Empty) return false;
      throw e;
    }
  }

  #value(id: number): Abs | undefined {
    const value = this.#eval.value(id);
    // a range on a character is two conditions, and the second must see what
    // the first left
    const n = this.#node(id);
    if (n?.[0] !== SymOp.CHARCODE || value?.k !== "num") return value;
    const at = this.#node(n[3]);
    const set = at?.[0] === SymOp.NUM ? this.#chars.get(n[2])?.get(toNumber(at[4])) : undefined;
    if (!set) return value;
    const narrowed = meetNum(value.n, { ...TOP_NUM, set });
    if (!narrowed) throw new Empty();
    return num(narrowed);
  }

  /** the character at `at` of string term `of` has one of `codes` */
  #note(of: number, at: number, codes: Ranges): void {
    let known = this.#chars.get(of);
    if (!known) this.#chars.set(of, (known = new Map()));
    const old = known.get(at);
    const both = old ? intersect(old, codes) : codes;
    if (!both.length) throw new Empty();
    if (old && equal(old, both)) return;
    known.set(at, both);
    this.noted = true;
  }

  #node(id: number): SymNode | undefined {
    return this.trace.nodes[id] || undefined;
  }

  #pair(id: number): [number, number] | undefined {
    const n = this.#node(id);
    return n && n[0] === SymOp.PAIR ? [n[2], n[3]] : undefined;
  }

  #meet(name: string, a: Abs): void {
    const old = this.vars.get(name);
    if (!old) return;
    const next = meetAbs(old, a);
    if (!next) throw new Empty();
    if (sameAbs(old, next)) return;
    this.vars.set(name, next);
    this.touched.add(name);
  }

  #cond(id: number, want: boolean, depth: number): void {
    const n = this.#node(id);
    if (!n || depth > MAX_DEPTH) return;
    const [op, , a, b] = n;
    const d = depth + 1;
    switch (op) {
      case SymOp.LNOT:
        return this.#cond(a, !want, d);
      case SymOp.VAR: {
        const decl = this.trace.vars[a];
        if (!decl) return;
        if (decl.kind === SymKind.BOOL) return this.#meet(decl.name, bool(want));
        if (decl.kind === SymKind.STR) return this.#length(id, want ? 1 : 0, want ? Infinity : 0, d);
        break;
      }
      case SymOp.LT:
      case SymOp.LE:
      case SymOp.GT:
      case SymOp.GE: {
        // as left < right (+ 1 for "<=")
        let [l, r] = op === SymOp.LT || op === SymOp.LE ? [a, b] : [b, a];
        let orEqual = op === SymOp.LE || op === SymOp.GE;
        if (!want) {
          [l, r] = [r, l];
          orEqual = !orEqual;
        }
        const x = asNum(this.#value(l));
        const y = asNum(this.#value(r));
        if (!x || !y) return;
        const off = orEqual ? 0 : 1;
        this.#number(l, interval(-Infinity, y.hi - off), d);
        this.#number(r, interval(x.lo + off, Infinity), d);
        return;
      }
      case SymOp.EQ:
      case SymOp.NE:
      case SymOp.SEQ:
      case SymOp.SNE: {
        const eq = op === SymOp.NE || op === SymOp.SNE ? !want : want;
        const x = this.#value(a);
        const y = this.#value(b);
        if (!x || !y) return;
        if (x.k === "str" && y.k === "str") return this.#equalStrings(a, b, x.s, y.s, eq, d);
        if (x.k === "bool" && y.k === "bool") {
          if (x.v !== undefined) this.#cond(b, eq ? x.v : !x.v, d);
          else if (y.v !== undefined) this.#cond(a, eq ? y.v : !y.v, d);
          return;
        }
        if (x.k !== "num" || y.k !== "num") return;
        if (eq) {
          const m = meetNum(x.n, y.n);
          if (!m) throw new Empty();
          this.#number(a, m, d);
          this.#number(b, m, d);
        } else {
          for (const [side, other] of [[a, y.n], [b, x.n]] as const) {
            const c = exactNum(other);
            if (c !== undefined) this.#exclude(side, c, d);
          }
        }
        return;
      }
      case SymOp.STARTS:
      case SymOp.ENDS:
      case SymOp.INCLUDES: {
        const t = strOnly(this.#value(b));
        const lit = t && exactStr(t);
        if (lit === undefined) return;
        if (!lit) {
          if (!want) throw new Empty();
          return;
        }
        if (want) {
          this.#length(a, lit.length, Infinity, d);
          if (op === SymOp.STARTS) for (let i = 0; i < Math.min(lit.length, HEAD); i++) this.#char(a, i, single(lit.charCodeAt(i)), d);
          else if (op === SymOp.ENDS) this.#suffix(a, lit, d);
        } else if (lit.length === 1) {
          const others = subtract(ALL_CHARS, single(lit.charCodeAt(0)));
          if (op === SymOp.INCLUDES) this.#every(a, others, d);
          else if (op === SymOp.STARTS) {
            const s = strOnly(this.#value(a));
            if (s && lenOf(s).lo > 0) this.#char(a, 0, others, d);
          }
        }
        return;
      }
      case SymOp.ISDIGITS:
        if (want) {
          this.#length(a, 1, Infinity, d);
          this.#every(a, DIGITS, d);
        }
        return;
      case SymOp.RETEST: {
        const pair = this.#pair(b);
        if (!pair) return;
        const pat = strOnly(this.#value(pair[0]));
        const source = pat && exactStr(pat);
        const f = asNum(this.#value(pair[1]));
        const flags = f && exactNum(f);
        const shape = source !== undefined && flags !== undefined ? regexShape(source, flags) : undefined;
        if (!shape) return;
        if (want) {
          if (shape.kind === "anchored") {
            this.#length(a, shape.min, shape.max, d);
            this.#every(a, shape.chars, d);
          } else this.#length(a, 1, Infinity, d);
        } else if (shape.kind === "search" && shape.exact) this.#every(a, subtract(ALL_CHARS, shape.chars), d);
        return;
      }
    }
    // a number used as a condition: nonzero
    if (this.#value(id)?.k !== "num") return;
    if (want) this.#exclude(id, 0, d);
    else this.#number(id, constant(0), d);
  }

  #equalStrings(a: number, b: number, x: Str, y: Str, eq: boolean, d: number): void {
    const ex = exactStr(x);
    const ey = exactStr(y);
    if (!eq) {
      if (ex === "") this.#length(b, 1, Infinity, d);
      if (ey === "") this.#length(a, 1, Infinity, d);
      return;
    }
    const p = lenOf(x);
    const q = lenOf(y);
    const lo = Math.max(p.lo, q.lo);
    const hi = Math.min(p.hi, q.hi);
    this.#length(a, lo, hi, d);
    this.#length(b, lo, hi, d);
    for (const [lit, side] of [[ex, b], [ey, a]] as const) {
      if (lit === undefined || !lit) continue;
      this.#every(side, charsOf(literalStr(lit)), d);
      for (let i = 0; i < Math.min(lit.length, HEAD); i++) this.#char(side, i, single(lit.charCodeAt(i)), d);
    }
  }

  /** number term `id` is not c */
  #exclude(id: number, c: number, d: number): void {
    const x = asNum(this.#value(id));
    if (!x) return;
    if (x.lo === c) this.#number(id, interval(c + 1, Infinity), d);
    else if (x.hi === c) this.#number(id, interval(-Infinity, c - 1), d);
    else if (this.#node(id)?.[0] === SymOp.CHARCODE) {
      this.#number(id, { ...TOP_NUM, set: subtract([[-1, ALL_CHARS[0]![1]]], single(c)) }, d);
    }
  }

  /** number term `id` lies in `target` */
  #number(id: number, target: Num, depth: number): void {
    const n = this.#node(id);
    if (!n || depth > MAX_DEPTH) return;
    const value = this.#value(id);
    if (!value || value.k !== "num") {
      if (value?.k === "bool" && n[0] === SymOp.VAR) {
        const t = containsNum(target, 1);
        const f = containsNum(target, 0);
        if (!t && !f) throw new Empty();
        if (t !== f) this.#cond(id, t, depth + 1);
      }
      return;
    }
    const m = meetNum(value.n, target);
    if (!m) throw new Empty();
    if (sameAbs(value, num(m))) return;
    const [op, , a, b] = n;
    const d = depth + 1;
    switch (op) {
      case SymOp.VAR: {
        const decl = this.trace.vars[a];
        if (decl?.kind === SymKind.NUM) this.#meet(decl.name, num(m));
        return;
      }
      case SymOp.TONUM:
      case SymOp.FLOOR:
      case SymOp.CEIL:
      case SymOp.TRUNC:
        return this.#number(a, m, d);
      case SymOp.NEG:
        return this.#number(a, negNum(m), d);
      case SymOp.ADD:
      case SymOp.SUB: {
        const x = asNum(this.#value(a));
        const y = asNum(this.#value(b));
        if (!x || !y) return;
        this.#number(a, op === SymOp.ADD ? subNum(m, y) : addNum(m, y), d);
        this.#number(b, op === SymOp.ADD ? subNum(m, x) : subNum(x, m), d);
        return;
      }
      case SymOp.MUL: {
        const x = asNum(this.#value(a));
        const y = asNum(this.#value(b));
        if (!x || !y) return;
        for (const [side, k] of [[a, exactNum(y)], [b, exactNum(x)]] as const) {
          if (k === undefined || k === 0) continue;
          const lo = k > 0 ? m.lo / k : m.hi / k;
          const hi = k > 0 ? m.hi / k : m.lo / k;
          const only = exactNum(m);
          if (only !== undefined && only % k !== 0) throw new Empty();
          this.#number(side, interval(Number.isFinite(lo) ? Math.ceil(lo) : lo, Number.isFinite(hi) ? Math.floor(hi) : hi), d);
        }
        return;
      }
      case SymOp.MOD: {
        const y = asNum(this.#value(b));
        const k = y && exactNum(y);
        const r = exactNum(m);
        if (k === undefined || k === 0 || r === undefined) return;
        // x - r is a multiple of k, and x has r's sign
        const lo = r > 0 ? r : -Infinity;
        const hi = r < 0 ? r : Infinity;
        return this.#number(a, withClass(lo, hi, Math.abs(k), r), d);
      }
      case SymOp.MIN:
        this.#number(a, interval(m.lo, Infinity), d);
        return this.#number(b, interval(m.lo, Infinity), d);
      case SymOp.MAX:
        this.#number(a, interval(-Infinity, m.hi), d);
        return this.#number(b, interval(-Infinity, m.hi), d);
      case SymOp.ABS:
        return this.#number(a, interval(-m.hi, m.hi), d);
      case SymOp.STRLEN:
        return this.#length(a, m.lo, m.hi, d);
      case SymOp.CHARCODE: {
        const i = asNum(this.#value(b));
        const at = i && exactNum(i);
        if (at === undefined || at < 0) return;
        if (m.hi < 0) return this.#length(a, 0, at, d);
        if (containsNum(m, -1)) return;
        const codes = intersect(m.set ?? [[m.lo, m.hi]], [[Math.max(0, m.lo), Math.min(ALL_CHARS[0]![1], m.hi)]]);
        this.#note(a, at, codes);
        return this.#char(a, at, codes, d);
      }
      case SymOp.INDEXOF:
        return this.#indexOf(a, b, m, d);
    }
  }

  #indexOf(a: number, b: number, m: Num, d: number): void {
    const pair = this.#pair(b);
    if (!pair) return;
    const t = strOnly(this.#value(pair[0]));
    const needle = t && exactStr(t);
    const f = asNum(this.#value(pair[1]));
    const from = f && exactNum(f);
    if (!needle || from === undefined) return;
    const start = Math.max(from, 0);
    if (m.lo >= 0) {
      this.#length(a, m.lo + needle.length, Infinity, d);
      const at = exactNum(m);
      if (at !== undefined) {
        for (let j = 0; j < Math.min(needle.length, HEAD); j++) this.#char(a, at + j, single(needle.charCodeAt(j)), d);
      }
      // nothing matches before the first match
      if (needle.length === 1 && start < HEAD) {
        const others = subtract(ALL_CHARS, single(needle.charCodeAt(0)));
        for (let i = start; i < Math.min(m.lo, HEAD); i++) this.#char(a, i, others, d);
      }
    } else if (m.hi < 0 && needle.length === 1 && start === 0) this.#every(a, subtract(ALL_CHARS, single(needle.charCodeAt(0))), d);
  }

  /** string term `id` has a length in [lo, hi] */
  #length(id: number, lo: number, hi: number, depth: number): void {
    const n = this.#node(id);
    if (!n || depth > MAX_DEPTH) return;
    const s = strOnly(this.#value(id));
    if (!s) return;
    const len = lenOf(s);
    lo = Math.max(lo, len.lo);
    hi = Math.min(hi, len.hi);
    if (lo > hi) throw new Empty();
    if (lo === len.lo && hi === len.hi) return;
    const [op, , a, b] = n;
    const d = depth + 1;
    if (op === SymOp.VAR) {
      const decl = this.trace.vars[a];
      if (decl?.kind === SymKind.STR) this.#meet(decl.name, str([{ lo, hi, chars: ALL_CHARS, head: [] }]));
    } else if (op === SymOp.ADD) {
      const x = strOnly(this.#value(a));
      const y = strOnly(this.#value(b));
      if (!x || !y) return;
      const p = lenOf(x);
      const q = lenOf(y);
      this.#length(a, lo - q.hi, hi - q.lo, d);
      this.#length(b, lo - p.hi, hi - p.lo, d);
    } else if (op === SymOp.LOWER || op === SymOp.UPPER) {
      this.#length(a, lo, hi, d);
    } else if (op === SymOp.SLICE || op === SymOp.SUBSTRING) {
      const cut = this.#cut(id);
      if (!cut) return;
      const { of, start, end } = cut;
      // a non-empty piece lies inside the string
      if (lo > 0) this.#length(of, start + lo, Infinity, d);
      if (end === "rest" && Number.isFinite(hi)) this.#length(of, 0, start + hi, d);
    }
  }

  /** a slice of `of` from a constant start to a constant end or its end */
  #cut(id: number): { of: number; start: number; end: number | "rest" } | undefined {
    const n = this.#node(id)!;
    const pair = this.#pair(n[3]);
    if (!pair) return undefined;
    const x = asNum(this.#value(pair[0]));
    const start = x && exactNum(x);
    if (start === undefined || start < 0) return undefined;
    const e = this.#node(pair[1]);
    if (e && e[0] === SymOp.STRLEN && e[2] === n[2]) return { of: n[2], start, end: "rest" };
    const y = asNum(this.#value(pair[1]));
    const end = y && exactNum(y);
    // substring swaps ends that are out of order; slice then yields ""
    if (end === undefined || end < start) return undefined;
    return { of: n[2], start, end };
  }

  /** string term `id` has a character at position k, and it is in `set` */
  #char(id: number, k: number, set: Ranges, depth: number): void {
    const n = this.#node(id);
    if (!n || depth > MAX_DEPTH || k < 0) return;
    const s = strOnly(this.#value(id));
    if (!s) return;
    if (k >= lenOf(s).hi || !intersects(charsAt(s, k), set)) throw new Empty();
    const [op, , a, b] = n;
    const d = depth + 1;
    if (op === SymOp.VAR) {
      const decl = this.trace.vars[a];
      if (decl?.kind !== SymKind.STR) return;
      const head: Ranges[] = [];
      if (k < HEAD) {
        for (let i = 0; i < k; i++) head.push(ALL_CHARS);
        head.push(set);
      }
      this.#meet(decl.name, str([{ lo: k + 1, hi: Infinity, chars: ALL_CHARS, head }]));
      return;
    }
    this.#length(id, k + 1, Infinity, d);
    if (op === SymOp.ADD) {
      const x = strOnly(this.#value(a));
      if (!x) return;
      const p = lenOf(x);
      if (k < p.lo) this.#char(a, k, set, d);
      else if (p.lo === p.hi) this.#char(b, k - p.lo, set, d);
    } else if (op === SymOp.LOWER || op === SymOp.UPPER) {
      this.#char(a, k, unmapCase(set, op === SymOp.LOWER), d);
    } else if (op === SymOp.SLICE || op === SymOp.SUBSTRING) {
      const cut = this.#cut(id);
      if (cut) this.#char(cut.of, cut.start + k, set, d);
    } else if ((op === SymOp.STRAT || op === SymOp.STRIDX) && k === 0) {
      const i = asNum(this.#value(b));
      const at = i && exactNum(i);
      if (at !== undefined) this.#char(a, at, set, d);
    }
  }

  /** string term `id` ends with `lit` (it is long enough) */
  #suffix(id: number, lit: string, depth: number): void {
    const s = strOnly(this.#value(id));
    if (!s || depth > MAX_DEPTH) return;
    const len = lenOf(s);
    if (len.lo === len.hi) {
      for (let j = 0; j < Math.min(lit.length, HEAD); j++) this.#char(id, len.lo - lit.length + j, single(lit.charCodeAt(j)), depth + 1);
      return;
    }
    const n = this.#node(id);
    if (!n || n[0] !== SymOp.ADD) return;
    const last = strOnly(this.#value(n[3]));
    if (!last) return;
    const q = lenOf(last);
    if (q.lo >= lit.length) this.#suffix(n[3], lit, depth + 1);
    else if (q.lo === q.hi) {
      // the last piece holds the end of lit, the rest ends with its start
      const keep = lit.length - q.lo;
      const tail = exactStr(last);
      if (tail !== undefined && tail !== lit.slice(keep)) throw new Empty();
      this.#suffix(n[2], lit.slice(0, keep), depth + 1);
    }
  }

  /** every character of string term `id` is in `set` */
  #every(id: number, set: Ranges, depth: number): void {
    const n = this.#node(id);
    if (!n || depth > MAX_DEPTH) return;
    const s = strOnly(this.#value(id));
    if (!s || subset(charsOf(s), set)) return;
    for (const p of s) if (p.lo > 0 && !intersects(p.chars, set)) throw new Empty();
    const [op, , a, b] = n;
    const d = depth + 1;
    if (op === SymOp.VAR) {
      const decl = this.trace.vars[a];
      if (decl?.kind === SymKind.STR) this.#meet(decl.name, str([{ lo: 0, hi: Infinity, chars: set, head: [] }]));
    } else if (op === SymOp.ADD) {
      if (strOnly(this.#value(a))) this.#every(a, set, d);
      if (strOnly(this.#value(b))) this.#every(b, set, d);
    } else if (op === SymOp.LOWER || op === SymOp.UPPER) {
      this.#every(a, unmapCase(set, op === SymOp.LOWER), d);
    }
  }
}
