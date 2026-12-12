// Concrete evaluation of symbolic expressions under an assignment of the
// input variables, so candidate inputs can be checked without a solver.
//
// The semantics are those of the SMT-LIB text SmtTranslator emits for the
// Int and Real number sorts, not those of JavaScript: arithmetic is exact,
// str.at out of range is "", and so on. Whatever cannot be reproduced exactly
// (division by zero, rounding, regexes, bitwise ops) evaluates to undefined:
// "don't know", never a guess.
//
// A loose evaluator (search.ts) also computes those with JavaScript's own
// semantics: its values are guesses that a run of the program checks.
import { regexFlagString } from "./regex.ts";
import { SymKind, SymOp, toNumber, type SymNode, type SymTrace } from "./sym.ts";

export type Value = number | boolean | string;

/** strings longer than this are not built */
const MAX_STR = 100_000;

/** a finite double as numerator / 2^shift, exactly */
function fraction(d: number): [bigint, bigint] {
  let k = 0n;
  while (!Number.isInteger(d)) {
    d *= 2;
    k++;
  }
  return [BigInt(d), k];
}

/** true if `r` is exactly x op y, without rounding */
export function exact(r: number, x: number, op: "+" | "-" | "*", y: number): boolean {
  if (!Number.isFinite(r) || !Number.isFinite(x) || !Number.isFinite(y)) return false;
  if (Number.isSafeInteger(r) && Number.isSafeInteger(x) && Number.isSafeInteger(y)) {
    // a safe integer result of safe integers is exact for + and -; a product
    // that rounds is never safe
    return true;
  }
  const [a, i] = fraction(x);
  const [b, j] = fraction(y);
  const [c, k] = fraction(r);
  let n: bigint;
  let shift: bigint;
  if (op === "*") {
    n = a * b;
    shift = i + j;
  } else {
    shift = i > j ? i : j;
    const p = a << (shift - i);
    const q = b << (shift - j);
    n = op === "+" ? p + q : p - q;
  }
  return n << k === c << shift;
}

/** -0 is 0 in SMT-LIB */
const num = (n: number) => (n === 0 ? 0 : n);

const PAIRED = new Set<number>([SymOp.INDEXOF, SymOp.LASTINDEXOF, SymOp.SLICE, SymOp.SUBSTRING]);
const UNARY = new Set<number>([
  SymOp.NEG, SymOp.TONUM, SymOp.LNOT, SymOp.STRLEN, SymOp.ISDIGITS, SymOp.TOSTR, SymOp.STRTOINT, SymOp.PARSEINT,
  SymOp.FLOOR, SymOp.CEIL, SymOp.TRUNC, SymOp.ABS, SymOp.LOWER, SymOp.UPPER, SymOp.FROMCHARCODE,
]);
const BINARY = new Set<number>([
  SymOp.ADD, SymOp.SUB, SymOp.MUL, SymOp.DIV, SymOp.MOD, SymOp.POW, SymOp.LT, SymOp.LE, SymOp.GT, SymOp.GE,
  SymOp.EQ, SymOp.NE, SymOp.SEQ, SymOp.SNE, SymOp.STRAT, SymOp.STRIDX, SymOp.AT, SymOp.CHARCODE, SymOp.INCLUDES,
  SymOp.STARTS, SymOp.ENDS, SymOp.MIN, SymOp.MAX,
]);

/** evaluates the nodes of one trace under one assignment (memoized) */
export class Evaluator {
  /** the op that first could not be evaluated (a missing variable is VAR) */
  blocked: number | undefined;
  #memo = new Map<number, Value | undefined>();
  #trace: SymTrace;
  #env: (name: string) => Value | undefined;
  #loose: boolean;

  constructor(trace: SymTrace, env: (name: string) => Value | undefined, loose = false) {
    this.#trace = trace;
    this.#env = env;
    this.#loose = loose;
  }

  /** the value of node `id`, or undefined if it cannot be decided */
  value(id: number): Value | undefined {
    // iterative: loops build expression chains thousands of nodes deep
    const stack = [id];
    while (stack.length) {
      const n = stack[stack.length - 1]!;
      if (this.#memo.has(n)) {
        stack.pop();
        continue;
      }
      const node = this.#trace.nodes[n];
      const args = node ? this.#args(node[0], node[2], node[3]) : undefined;
      if (!node || !args) {
        this.blocked ??= node ? node[0] : 0;
        this.#memo.set(n, undefined);
        stack.pop();
        continue;
      }
      const pending = args.filter((x) => !this.#memo.has(x));
      if (pending.length) {
        stack.push(...pending);
        continue;
      }
      stack.pop();
      const vals = args.map((x) => this.#memo.get(x));
      let v: Value | undefined;
      if (vals.every((x) => x !== undefined)) {
        v = this.#apply(n, vals as Value[]);
        if (v === undefined) this.blocked ??= node[0];
      }
      this.#memo.set(n, v);
    }
    return this.#memo.get(id);
  }

  /** truth of node `id` as a branch condition (SmtTranslator.toBool) */
  truth(id: number): boolean | undefined {
    const v = this.value(id);
    return v === undefined ? undefined : toBool(v);
  }

  /** operand node ids, or undefined for ops not modeled here */
  #args(op: number, a: number, b: number): number[] | undefined {
    if (op === SymOp.VAR || op === SymOp.NUM || op === SymOp.BOOL || op === SymOp.STR) return [];
    if (UNARY.has(op)) return [a];
    if (BINARY.has(op) || (this.#loose && LOOSE_BINARY.has(op))) return [a, b];
    if (this.#loose && op === SymOp.BNOT) return [a];
    if (PAIRED.has(op) || (this.#loose && op === SymOp.RETEST)) {
      const pair = this.#trace.nodes[b];
      return pair && pair[0] === SymOp.PAIR ? [a, pair[2], pair[3]] : undefined;
    }
    return undefined;
  }

  #apply(id: number, v: Value[]): Value | undefined {
    const [op, , a, , c] = this.#trace.nodes[id] as SymNode;
    const [x, y, z] = v;
    if (this.#loose) {
      const r = loose(op, x, y, z);
      if (r !== undefined) return r;
    }
    switch (op) {
      case SymOp.VAR: {
        const decl = this.#trace.vars[a];
        if (!decl) return undefined;
        const val = this.#env(decl.name);
        const want = decl.kind === SymKind.BOOL ? "boolean" : decl.kind === SymKind.STR ? "string" : "number";
        if (typeof val !== want || (want === "number" && !Number.isFinite(val))) return undefined;
        return val;
      }
      case SymOp.NUM: {
        const n = toNumber(c);
        return Number.isFinite(n) ? num(n) : undefined;
      }
      case SymOp.BOOL:
        return !!toNumber(c);
      case SymOp.STR:
        return this.#trace.strs?.[toNumber(c)];
      case SymOp.ADD:
        if (typeof x === "string" || typeof y === "string") {
          const l = toStr(x!);
          const r = toStr(y!);
          return l === undefined || r === undefined || l.length + r.length > MAX_STR ? undefined : l + r;
        }
        return arith(toNum(x!), "+", toNum(y!));
      case SymOp.SUB:
        return arith(toNum(x!), "-", toNum(y!));
      case SymOp.MUL:
        return arith(toNum(x!), "*", toNum(y!));
      case SymOp.DIV: {
        const p = toNum(x!);
        const q = toNum(y!);
        if (p === undefined || q === undefined || q === 0) return undefined; // x/0 is uninterpreted
        const r = p / q;
        return exact(p, r, "*", q) ? num(r) : undefined;
      }
      case SymOp.MOD: {
        const p = toNum(x!);
        const q = toNum(y!);
        if (p === undefined || q === undefined || q === 0 || !Number.isSafeInteger(p) || !Number.isSafeInteger(q)) return undefined;
        return num(p % q);
      }
      case SymOp.POW: {
        const p = toNum(x!);
        const e = toNum(y!);
        if (p === undefined || e === undefined || !Number.isInteger(e) || e < 0 || e > 8) return undefined;
        let r: number | undefined = 1;
        for (let i = 0; i < e && r !== undefined; i++) r = arith(r, "*", p);
        return r;
      }
      case SymOp.NEG: {
        const p = toNum(x!);
        return p === undefined ? undefined : num(-p);
      }
      case SymOp.TONUM:
        return toNum(x!);
      case SymOp.LT:
      case SymOp.LE:
      case SymOp.GT:
      case SymOp.GE: {
        // SMT strings hold one character per UTF-16 unit, so str.< orders as JS does
        const strings = typeof x === "string" && typeof y === "string";
        const l = strings ? x : toNum(x!);
        const r = strings ? y : toNum(y!);
        if (l === undefined || r === undefined) return undefined;
        return op === SymOp.LT ? l < r : op === SymOp.LE ? l <= r : op === SymOp.GT ? l > r : l >= r;
      }
      case SymOp.EQ:
      case SymOp.NE:
      case SymOp.SEQ:
      case SymOp.SNE: {
        const strict = op === SymOp.SEQ || op === SymOp.SNE;
        let eq: boolean;
        if (typeof x === typeof y) eq = x === y;
        else if (strict) eq = false;
        else {
          const l = toNum(x!);
          const r = toNum(y!);
          if (l === undefined || r === undefined) return undefined;
          eq = l === r;
        }
        return op === SymOp.NE || op === SymOp.SNE ? !eq : eq;
      }
      case SymOp.LNOT:
        return !toBool(x!);
      case SymOp.STRLEN:
        return typeof x === "string" ? x.length : undefined;
      case SymOp.STRAT:
      case SymOp.STRIDX:
        return typeof x === "string" && isIndex(y) ? charAt(x, y) : undefined;
      case SymOp.AT:
        return typeof x === "string" && isIndex(y) ? charAt(x, y < 0 ? x.length + y : y) : undefined;
      case SymOp.CHARCODE: {
        if (typeof x !== "string" || !isIndex(y)) return undefined;
        const ch = charAt(x, y);
        return ch === "" ? -1 : ch.charCodeAt(0);
      }
      case SymOp.ISDIGITS:
        return typeof x === "string" ? /^[0-9]+$/.test(x) : undefined;
      case SymOp.INDEXOF: {
        if (typeof x !== "string" || typeof y !== "string" || !isIndex(z)) return undefined;
        const from = Math.max(z, 0);
        // str.indexof is -1 past the end, even for the empty string
        return from > x.length ? -1 : x.indexOf(y, from);
      }
      case SymOp.LASTINDEXOF: {
        if (typeof x !== "string" || typeof y !== "string" || !isIndex(z)) return undefined;
        const from = Math.max(z, 0);
        if (y === "") return Math.min(from, x.length);
        return (z === x.length ? x : substr(x, 0, from + y.length)).lastIndexOf(y);
      }
      case SymOp.INCLUDES:
        return typeof x === "string" && typeof y === "string" ? x.includes(y) : undefined;
      case SymOp.STARTS:
        return typeof x === "string" && typeof y === "string" ? x.startsWith(y) : undefined;
      case SymOp.ENDS:
        return typeof x === "string" && typeof y === "string" ? x.endsWith(y) : undefined;
      case SymOp.SLICE: {
        if (typeof x !== "string" || !isIndex(y) || !isIndex(z)) return undefined;
        const norm = (i: number) => (i < 0 ? Math.max(x.length + i, 0) : i);
        return substr(x, norm(y), norm(z) - norm(y));
      }
      case SymOp.SUBSTRING:
        return typeof x === "string" && isIndex(y) && isIndex(z) ? x.substring(y, z) : undefined;
      case SymOp.TOSTR:
        return toStr(x!);
      case SymOp.FROMCHARCODE: {
        const p = toNum(x!);
        if (p === undefined) return undefined;
        // past the end of a string: "", as the translation's str.at
        const read = this.#trace.nodes[a];
        if (p === -1 && read && read[0] === SymOp.CHARCODE) return "";
        return String.fromCharCode(p);
      }
      case SymOp.STRTOINT:
      case SymOp.PARSEINT: {
        if (typeof x !== "string") return undefined;
        if (!/^[0-9]+$/.test(x)) return -1; // str.to_int
        const n = Number(x);
        return Number.isSafeInteger(n) ? n : undefined;
      }
      case SymOp.LOWER:
        return typeof x === "string" ? x.replace(/[A-Z]+/g, (s) => s.toLowerCase()) : undefined;
      case SymOp.UPPER:
        return typeof x === "string" ? x.replace(/[a-z]+/g, (s) => s.toUpperCase()) : undefined;
      case SymOp.FLOOR:
      case SymOp.CEIL:
      case SymOp.TRUNC: {
        const p = toNum(x!);
        if (p === undefined) return undefined;
        return num(op === SymOp.FLOOR ? Math.floor(p) : op === SymOp.CEIL ? Math.ceil(p) : Math.trunc(p));
      }
      case SymOp.ABS: {
        const p = toNum(x!);
        return p === undefined ? undefined : Math.abs(p);
      }
      case SymOp.MIN:
      case SymOp.MAX: {
        const p = toNum(x!);
        const q = toNum(y!);
        if (p === undefined || q === undefined) return undefined;
        return op === SymOp.MIN ? Math.min(p, q) : Math.max(p, q);
      }
      default:
        return undefined;
    }
  }
}

const LOOSE_BINARY = new Set<number>([SymOp.SHL, SymOp.SAR, SymOp.SHR, SymOp.BAND, SymOp.BOR, SymOp.BXOR]);

const regexes = new Map<string, RegExp | null>();

/** what JavaScript computes for the ops the exact semantics leave undecided */
function loose(op: number, x: Value | undefined, y: Value | undefined, z: Value | undefined): Value | undefined {
  const p = x === undefined ? undefined : toNum(x);
  const q = y === undefined ? undefined : toNum(y);
  switch (op) {
    case SymOp.DIV:
      return p === undefined || q === undefined || q === 0 ? undefined : num(p / q);
    case SymOp.MOD:
      return p === undefined || q === undefined || q === 0 ? undefined : num(p % q);
    case SymOp.POW: {
      const r = p === undefined || q === undefined ? undefined : p ** q;
      return r !== undefined && Number.isFinite(r) ? num(r) : undefined;
    }
    case SymOp.BNOT:
      return p === undefined ? undefined : ~p;
    case SymOp.SHL:
      return p === undefined || q === undefined ? undefined : p << q;
    case SymOp.SAR:
      return p === undefined || q === undefined ? undefined : p >> q;
    case SymOp.SHR:
      return p === undefined || q === undefined ? undefined : p >>> q;
    case SymOp.BAND:
      return p === undefined || q === undefined ? undefined : p & q;
    case SymOp.BOR:
      return p === undefined || q === undefined ? undefined : p | q;
    case SymOp.BXOR:
      return p === undefined || q === undefined ? undefined : p ^ q;
    case SymOp.RETEST: {
      if (typeof x !== "string" || typeof y !== "string" || typeof z !== "number") return undefined;
      const key = `${z}/${y}`;
      let re = regexes.get(key);
      if (re === undefined) {
        try {
          re = new RegExp(y, regexFlagString(z).replace(/[gy]/g, ""));
        } catch {
          re = null;
        }
        regexes.set(key, re);
      }
      return re ? re.test(x) : undefined;
    }
    default:
      return undefined;
  }
}

function toBool(v: Value): boolean {
  return typeof v === "boolean" ? v : typeof v === "number" ? v !== 0 : v !== "";
}

function toNum(v: Value): number | undefined {
  return typeof v === "number" ? v : typeof v === "boolean" ? Number(v) : undefined;
}

/** SmtTranslator.toStr: strings, booleans and integers */
function toStr(v: Value): string | undefined {
  if (typeof v !== "number") return String(v);
  return Number.isInteger(v) ? BigInt(v).toString() : undefined;
}

function arith(x: number | undefined, op: "+" | "-" | "*", y: number | undefined): number | undefined {
  if (x === undefined || y === undefined) return undefined;
  const r = op === "+" ? x + y : op === "-" ? x - y : x * y;
  return exact(r, x, op, y) ? num(r) : undefined;
}

function isIndex(v: Value | undefined): v is number {
  return typeof v === "number" && Number.isInteger(v);
}

function charAt(s: string, i: number): string {
  return i >= 0 && i < s.length ? s[i]! : "";
}

/** str.substr: "" when i is out of range or n <= 0 */
function substr(s: string, i: number, n: number): string {
  return i < 0 || i >= s.length || n <= 0 ? "" : s.slice(i, i + n);
}
