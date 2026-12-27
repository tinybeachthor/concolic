// Symbolic traces produced by the patched engine, and their translation to
// SMT-LIB for Z3. Mirrors engine/sym/sym.h.
import { createHash } from "node:crypto";
import { RegexUnsupported, regexTestTerm } from "./regex.ts";

export const SymOp = {
  VAR: 1, NUM: 2, BOOL: 3,
  ADD: 4, SUB: 5, MUL: 6, DIV: 7, MOD: 8, POW: 9,
  NEG: 10, TONUM: 11, BNOT: 12,
  SHL: 13, SAR: 14, SHR: 15, BAND: 16, BOR: 17, BXOR: 18,
  LT: 19, LE: 20, GT: 21, GE: 22,
  EQ: 23, NE: 24, SEQ: 25, SNE: 26,
  LNOT: 27,
  STR: 28, PAIR: 29, STRLEN: 30, STRAT: 31, AT: 32, CHARCODE: 33,
  INDEXOF: 34, INCLUDES: 35, STARTS: 36, ENDS: 37, SLICE: 38, SUBSTRING: 39,
  TOSTR: 40, STRTOINT: 41,
  FLOOR: 42, CEIL: 43, TRUNC: 44, ABS: 45, MIN: 46, MAX: 47,
  STRIDX: 48, ISDIGITS: 49, PARSEINT: 50,
  LASTINDEXOF: 51, LOWER: 52, UPPER: 53, RETEST: 54, FROMCHARCODE: 55,
} as const;
export type SymOp = (typeof SymOp)[keyof typeof SymOp];

export const SymKind = {
  NUM: 0,
  BOOL: 1,
  STR: 2,
} as const;
export type SymKind = (typeof SymKind)[keyof typeof SymKind];

/** concrete constants that JSON cannot carry are sent as strings */
export type SymNumber = number | "NaN" | "Infinity" | "-Infinity" | "-0";

export interface SymVar {
  name: string;
  kind: SymKind;
  node: number;
  /** a string for string variables */
  concrete: SymNumber | string;
  /** trace length when the variable was created */
  at?: number;
}

/** [op, kind, a, b, c] */
export type SymNode = [SymOp, SymKind, number, number, SymNumber];
/** [line, col, pc, node, taken] in bundle coordinates */
export type SymBranch = [number, number, number, number, 0 | 1];

export interface SymEvent {
  kind: string;
  detail: string;
  line: number;
  col: number;
  count: number;
}

export interface SymTrace {
  vars: SymVar[];
  /** index 0 is a placeholder */
  nodes: (SymNode | 0)[];
  /** string table for STR constants */
  strs: string[];
  trace: SymBranch[];
  /** [trace length when recorded, boolean node]: concretizations to keep */
  pins?: [number, number][];
  events: SymEvent[];
  /** fingerprint of the branches on concrete conditions, in order */
  shape?: number;
  /** branch sides executed, on symbolic data or not (see sym_dump_json) */
  cov?: number[];
  truncated: boolean;
}

export function toNumber(n: SymNumber): number {
  if (typeof n === "number") return n;
  if (n === "NaN") return NaN;
  if (n === "Infinity") return Infinity;
  if (n === "-Infinity") return -Infinity;
  return -0;
}

// ---- SMT translation ------------------------------------------------------
//
// Numbers are encoded in one of three theories, chosen per query:
//   Int  - exact for integer arithmetic, `/` goes to Real; default
//   Real - for fractional inputs
//   BV   - 64-bit two's complement; exact for JS bitwise ops and integer %,
//          used when a query touches bitwise operators (Int<->BV conversion
//          is very slow in Z3). `/` and fractional constants are unsupported.

export type Sort = "Int" | "Real" | "Bool" | "BV" | "String";
export interface Term {
  s: string;
  sort: Sort;
}

/** thrown when an expression has no SMT model yet; the constraint is skipped */
export class Unsupported extends Error {}

export type NumberSort = "Int" | "Real" | "BV";

const BITWISE = new Set<number>([SymOp.BNOT, SymOp.SHL, SymOp.SAR, SymOp.SHR, SymOp.BAND, SymOp.BOR, SymOp.BXOR]);

export function smtVarName(name: string): string {
  return `|${name.replace(/[|\\]/g, "_")}|`;
}

function bigLit(n: bigint): string {
  return n < 0n ? `(- ${-n})` : `${n}`;
}

/**
 * SMT-LIB string literal. Each UTF-16 code unit becomes one SMT character,
 * so str.len matches JS .length.
 */
export function strLit(s: string): string {
  let out = '"';
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 0x22) out += '""';
    else if (c >= 0x20 && c <= 0x7e && c !== 0x5c) out += s[i];
    else out += `\\u{${c.toString(16)}}`;
  }
  return out + '"';
}

function bvLit(n: bigint): string {
  return n < 0n ? `(bvneg (_ bv${-n} 64))` : `(_ bv${n} 64)`;
}

/** exact SMT literal for a finite double */
export function numLit(d: number, sort: NumberSort): Term {
  if (!Number.isFinite(d)) throw new Unsupported(`non-finite constant ${d}`);
  if (Number.isInteger(d)) {
    const b = BigInt(d);
    if (sort === "Int") return { s: bigLit(b), sort: "Int" };
    if (sort === "BV") {
      if (b >= 2n ** 63n || b < -(2n ** 63n)) throw new Unsupported(`constant ${d} exceeds 64 bits`);
      return { s: bvLit(b), sort: "BV" };
    }
    return { s: b < 0n ? `(- ${-b}.0)` : `${b}.0`, sort: "Real" };
  }
  if (sort === "BV") throw new Unsupported(`fractional constant ${d} in bit-vector mode`);
  // non-integer: d = p / 2^k exactly; doubling a double is exact
  let x = d;
  let k = 0n;
  while (!Number.isInteger(x)) {
    x *= 2;
    k++;
  }
  const p = BigInt(x);
  const q = 1n << k;
  const frac = `(/ ${p < 0n ? -p : p}.0 ${q}.0)`;
  return { s: p < 0n ? `(- ${frac})` : frac, sort: "Real" };
}

// ---- Int term constructors that fold what is decidable syntactically -------
// String index arithmetic otherwise produces towers of ite with constant
// conditions, which the string solver handles far worse than the plain term.

/** value of an Int literal term (`5`, `(- 5)`), or undefined */
function intLitVal(s: string): bigint | undefined {
  if (/^\d+$/.test(s)) return BigInt(s);
  const m = /^\(- (\d+)\)$/.exec(s);
  return m ? -BigInt(m[1]!) : undefined;
}

/** syntactically known to be >= 0 */
function intNonNeg(s: string): boolean {
  const v = intLitVal(s);
  if (v !== undefined) return v >= 0n;
  return s.startsWith("(str.len ") || s.startsWith("(abs ");
}

function intAdd(x: string, y: string): string {
  const a = intLitVal(x);
  const b = intLitVal(y);
  if (a !== undefined && b !== undefined) return bigLit(a + b);
  if (a === 0n) return y;
  if (b === 0n) return x;
  return `(+ ${x} ${y})`;
}

function intSub(x: string, y: string): string {
  const a = intLitVal(x);
  const b = intLitVal(y);
  if (a !== undefined && b !== undefined) return bigLit(a - b);
  if (b === 0n) return x;
  if (x === y) return "0";
  return `(- ${x} ${y})`;
}

/** x < y, folded when decidable */
function intLt(x: string, y: string): string {
  const a = intLitVal(x);
  const b = intLitVal(y);
  if (a !== undefined && b !== undefined) return a < b ? "true" : "false";
  if (x === y) return "false";
  if (b === 0n && intNonNeg(x)) return "false";
  return `(< ${x} ${y})`;
}

function ite(c: string, a: string, b: string): string {
  if (c === "true" || a === b) return a;
  if (c === "false") return b;
  return `(ite ${c} ${a} ${b})`;
}

/** true if any node reachable from `roots` is a bitwise operator */
export function usesBitwise(trace: SymTrace, roots: number[]): boolean {
  const seen = new Set<number>();
  const stack = [...roots];
  while (stack.length) {
    const id = stack.pop()!;
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const n = trace.nodes[id];
    if (!n) continue;
    const [op, , a, b] = n;
    if (BITWISE.has(op)) return true;
    if (op !== SymOp.VAR && op !== SymOp.NUM && op !== SymOp.BOOL && op !== SymOp.STR) stack.push(a, b);
  }
  return false;
}

const TWO32 = "4294967296";

/** terms longer than this get a define-fun and are referenced by name */
const DEFINE_MIN = 160;

/** names of definitions and auxiliary constants in SMT text */
const SUPPORT_NAME = /\|\$[ad][A-Za-z0-9_-]+\|/g;

function contentName(prefix: string, text: string): string {
  return `|$${prefix}${createHash("sha256").update(text).digest("base64url").slice(0, 22)}|`;
}

export class SmtTranslator {
  readonly trace: SymTrace;
  readonly numberSort: NumberSort;
  #memo = new Map<number, Term | Unsupported>();
  /** auxiliary constants for terms with no direct SMT-LIB form */
  #aux: { name: string; decl: string; def: string }[] = [];
  /**
   * Shared subterms as (define-fun name () Sort body), in creation order
   * (dependencies first). Names are content hashes, so the same formula has
   * the same text in every run and session (the query cache relies on it).
   * Without them, terms repeated inside other terms (loop indexes, slice
   * bounds) make the text grow exponentially.
   */
  #defs = new Map<string, string>();

  constructor(trace: SymTrace, numberSort: NumberSort = "Int") {
    this.trace = trace;
    this.numberSort = numberSort;
  }

  /**
   * What `constraints` use besides input variables, directly or through
   * other definitions: declarations (auxiliary constants, then define-funs in
   * dependency order) and the auxiliary constants' defining assertions. Each
   * defining assertion is satisfiable for any input values, so adding them
   * never changes satisfiability.
   */
  auxFor(constraints: string[]): { decls: string[]; defs: string[] } {
    const aux = new Map(this.#aux.map((x) => [x.name, x]));
    const used = new Set<string>();
    const scan = (text: string) => {
      for (const m of text.matchAll(SUPPORT_NAME)) {
        const name = m[0];
        if (used.has(name)) continue;
        const body = aux.get(name)?.def ?? this.#defs.get(name);
        if (body === undefined) continue;
        used.add(name);
        scan(body);
      }
    };
    for (const c of constraints) scan(c);
    const xs = this.#aux.filter((x) => used.has(x.name));
    // auxiliary constants first: define-fun bodies may use them
    const funs = [...this.#defs].filter(([n]) => used.has(n)).map(([, d]) => d);
    return { decls: [...xs.map((x) => x.decl), ...funs], defs: xs.map((x) => x.def) };
  }

  /**
   * The constraints of a suspended state's pins, or null when one cannot be
   * expressed. Pins of reads at constant indexes (see sym_pin_inside in the
   * engine) only say how long a string is: one constraint per string states
   * that, in every number sort.
   */
  pins(nodes: Iterable<number>): string[] | null {
    const out: string[] = [];
    /** string node -> the highest index read inside it */
    const reads = new Map<number, number>();
    for (const n of nodes) {
      const read = this.#constantRead(n);
      if (read) {
        reads.set(read.str, Math.max(read.index, reads.get(read.str) ?? 0));
        continue;
      }
      const c = this.branch(n, true);
      if (c === null) return null;
      out.push(c);
    }
    try {
      for (const [str, index] of reads) out.push(`(< ${index} (str.len ${this.#str(this.term(str))}))`);
    } catch (e) {
      if (e instanceof Unsupported) return null;
      throw e;
    }
    return out;
  }

  /**
   * `node` as the pin of a read inside a string at a constant index: the
   * string, and the index from the start that shows it to be as long (at(-1)
   * shows what at(0) does).
   */
  #constantRead(node: number): { str: number; index: number } | null {
    const nodes = this.trace.nodes;
    const pin = nodes[node];
    if (!pin || pin[0] !== SymOp.SNE) return null;
    const read = nodes[pin[2]];
    const empty = nodes[pin[3]];
    if (!read || !empty || empty[0] !== SymOp.STR || this.trace.strs[toNumber(empty[4])] !== "") return null;
    if (read[0] !== SymOp.STRAT && read[0] !== SymOp.STRIDX && read[0] !== SymOp.AT) return null;
    const at = nodes[read[3]];
    if (!at || at[0] !== SymOp.NUM) return null;
    const i = toNumber(at[4]);
    if (!Number.isInteger(i) || (i < 0 && read[0] !== SymOp.AT)) return null;
    return { str: read[2], index: i < 0 ? -i - 1 : i };
  }

  #sortName(sort: Sort): string {
    return sort === "BV" ? "(_ BitVec 64)" : sort;
  }

  #varMemo = new Map<number, ReadonlySet<string>>();

  /**
   * Names of the input variables node `id` depends on (its taint). Iterative:
   * loops build expression chains thousands of nodes deep.
   */
  varsOf(id: number): ReadonlySet<string> {
    const memo = this.#varMemo;
    const stack: [number, boolean][] = [[id, false]];
    while (stack.length) {
      const [n, expanded] = stack.pop()!;
      if (!n || memo.has(n)) continue;
      const node = this.trace.nodes[n];
      if (!node) {
        memo.set(n, new Set());
        continue;
      }
      const [op, , a, b] = node;
      if (op === SymOp.VAR) {
        const v = this.trace.vars[a];
        memo.set(n, new Set(v ? [v.name] : []));
        continue;
      }
      if (op === SymOp.NUM || op === SymOp.BOOL || op === SymOp.STR) {
        memo.set(n, new Set());
        continue;
      }
      if (!expanded) {
        stack.push([n, true], [a, false], [b, false]);
        continue;
      }
      const ma = a ? memo.get(a) : undefined;
      const mb = b ? memo.get(b) : undefined;
      // share the child's set when the other side adds nothing
      if (!mb?.size) memo.set(n, ma ?? new Set());
      else if (!ma?.size) memo.set(n, mb);
      else memo.set(n, new Set([...ma, ...mb]));
    }
    return memo.get(id) ?? new Set();
  }

  /**
   * Variables that occur under number-to-string conversion (String(n),
   * "a" + n): str.from_int inside string constraints is where the solvers
   * give up most. Pinning these is the first resort for such queries.
   */
  hardVarsOf(ids: number[]): Set<string> {
    const out = new Set<string>();
    const seen = new Set<number>();
    const stack = [...ids];
    const kindOf = (n: number) => {
      const x = this.trace.nodes[n];
      return x ? x[1] : undefined;
    };
    while (stack.length) {
      const n = stack.pop()!;
      if (!n || seen.has(n)) continue;
      seen.add(n);
      const node = this.trace.nodes[n];
      if (!node) continue;
      const [op, kind, a, b] = node;
      if (op === SymOp.VAR || op === SymOp.NUM || op === SymOp.BOOL || op === SymOp.STR) continue;
      const hard: number[] = [];
      if (op === SymOp.TOSTR && kindOf(a) === SymKind.NUM) hard.push(a);
      else if (op === SymOp.ADD && kind === SymKind.STR) {
        // string concatenation with a number converts it
        if (kindOf(a) === SymKind.NUM) hard.push(a);
        if (kindOf(b) === SymKind.NUM) hard.push(b);
      }
      for (const h of hard) for (const v of this.varsOf(h)) out.add(v);
      stack.push(a, b);
    }
    return out;
  }

  #auxConst(sort: string, def: (name: string) => string): string {
    // named after its definition, like define-funs (see #defs)
    const name = contentName("a", `${sort} ${def("?")}`);
    if (!this.#aux.some((x) => x.name === name)) this.#aux.push({ name, decl: `(declare-const ${name} ${sort})`, def: def(name) });
    return name;
  }

  #numSortDecl(): string {
    return this.numberSort === "BV" ? "(_ BitVec 64)" : this.numberSort;
  }

  /**
   * Declarations for every input variable in the trace, then every auxiliary
   * constant and named subterm translated so far (a query needs only the
   * ones auxFor() lists for its constraints).
   */
  declarations(): string[] {
    const vars = this.trace.vars.map(
      (v) =>
        `(declare-const ${smtVarName(v.name)} ${
          v.kind === SymKind.BOOL ? "Bool" : v.kind === SymKind.STR ? "String" : this.#numSortDecl()
        })`,
    );
    return [...vars, ...this.#aux.map((x) => x.decl), ...this.#defs.values()];
  }

  /** constraint keeping numeric variable `name` within [-bound, bound] */
  bound(name: string, bound: number): string {
    const v = smtVarName(name);
    if (this.numberSort === "BV") {
      const b = BigInt(Math.trunc(bound));
      return `(and (bvsle ${bvLit(-b)} ${v}) (bvsle ${v} ${bvLit(b)}))`;
    }
    const lit = this.numberSort === "Int" ? `${Math.trunc(bound)}` : `${Math.trunc(bound)}.0`;
    return `(and (<= (- ${lit}) ${v}) (<= ${v} ${lit}))`;
  }

  /** why the last `branch` returned null */
  lastUnsupported?: string;

  /** SMT boolean for "branch condition `node` evaluated to `taken`", or null */
  branch(node: number, taken: boolean): string | null {
    try {
      const b = this.toBool(this.term(node));
      return taken ? b : `(not ${b})`;
    } catch (e) {
      if (e instanceof Unsupported) {
        this.lastUnsupported = e.message;
        return null;
      }
      throw e;
    }
  }

  term(id: number): Term {
    const m = this.#memo.get(id);
    if (m instanceof Unsupported) throw m;
    if (m) return m;
    try {
      let t = this.#build(id);
      if (t.s.length > DEFINE_MIN) {
        const name = contentName("d", `${t.sort} ${t.s}`);
        if (!this.#defs.has(name)) this.#defs.set(name, `(define-fun ${name} () ${this.#sortName(t.sort)} ${t.s})`);
        t = { s: name, sort: t.sort };
      }
      this.#memo.set(id, t);
      return t;
    } catch (e) {
      if (e instanceof Unsupported) this.#memo.set(id, e);
      throw e;
    }
  }

  // ---- coercions ----

  toBool(t: Term): string {
    switch (t.sort) {
      case "Bool": return t.s;
      case "Int": return `(not (= ${t.s} 0))`;
      case "Real": return `(not (= ${t.s} 0.0))`;
      case "BV": return `(not (= ${t.s} (_ bv0 64)))`;
      case "String": return `(not (= ${t.s} ""))`;
    }
  }

  toNum(t: Term): Term {
    if (t.sort === "String") throw new Unsupported("string to number coercion");
    if (t.sort !== "Bool") return t;
    switch (this.numberSort) {
      case "Int": return { s: `(ite ${t.s} 1 0)`, sort: "Int" };
      case "Real": return { s: `(ite ${t.s} 1.0 0.0)`, sort: "Real" };
      case "BV": return { s: `(ite ${t.s} (_ bv1 64) (_ bv0 64))`, sort: "BV" };
    }
  }

  toReal(t: Term): Term {
    const n = this.toNum(t);
    if (n.sort === "BV") throw new Unsupported("real arithmetic in bit-vector mode");
    return n.sort === "Int" ? { s: `(to_real ${n.s})`, sort: "Real" } : n;
  }

  /** brings two numeric terms to a common sort */
  unify(a: Term, b: Term): [Term, Term, Sort] {
    const x = this.toNum(a);
    const y = this.toNum(b);
    if (x.sort === y.sort) return [x, y, x.sort];
    if (x.sort === "BV" || y.sort === "BV") throw new Unsupported("mixed bit-vector and real terms");
    return [this.toReal(x), this.toReal(y), "Real"];
  }

  /** an integer-valued term (string indexes, lengths) */
  #int(t: Term): string {
    const n = this.toNum(t);
    if (n.sort !== "Int") throw new Unsupported(`string index of sort ${n.sort}`);
    return n.s;
  }

  #str(t: Term): string {
    if (t.sort !== "String") throw new Unsupported(`expected a string, got ${t.sort}`);
    return t.s;
  }

  /** JS ToUint16 of a number: truncated toward zero, modulo 2^16 */
  #uint16(t: Term): string {
    const n = this.toNum(t);
    if (n.sort === "BV") return `(bv2int ((_ extract 15 0) ${n.s}))`;
    const i = n.sort === "Int" ? n.s : `(ite (>= ${n.s} 0.0) (to_int ${n.s}) (- (to_int (- ${n.s}))))`;
    return `(mod ${i} 65536)`;
  }

  /** JS ToString for numbers and booleans */
  toStr(t: Term): string {
    switch (t.sort) {
      case "String": return t.s;
      case "Bool": return `(ite ${t.s} "true" "false")`;
      case "Int": return `(ite (>= ${t.s} 0) (str.from_int ${t.s}) (str.++ "-" (str.from_int (- ${t.s}))))`;
      default: throw new Unsupported(`ToString of ${t.sort}`);
    }
  }

  /** the two operands of a PAIR node */
  #pair(id: number): [Term, Term] {
    const n = this.trace.nodes[id];
    if (!n || n[0] !== SymOp.PAIR) throw new Unsupported("malformed argument pair");
    return [this.term(n[2]), this.term(n[3])];
  }

  /** ToInt32 as a 32-bit vector */
  #int32(t: Term): string {
    const n = this.toNum(t);
    if (n.sort === "BV") return `((_ extract 31 0) ${n.s})`;
    if (n.sort === "Int") return `((_ int2bv 32) ${n.s})`;
    throw new Unsupported("bitwise op on non-integer");
  }

  /** signed 32-bit vector back to a number term */
  #fromInt32(bv: string): Term {
    if (this.numberSort === "BV") return { s: `((_ sign_extend 32) ${bv})`, sort: "BV" };
    return { s: `(ite (bvslt ${bv} #x00000000) (- (bv2int ${bv}) ${TWO32}) (bv2int ${bv}))`, sort: "Int" };
  }

  /** unsigned 32-bit vector back to a number term */
  #fromUint32(bv: string): Term {
    if (this.numberSort === "BV") return { s: `((_ zero_extend 32) ${bv})`, sort: "BV" };
    return { s: `(bv2int ${bv})`, sort: "Int" };
  }

  /**
   * `x.toLowerCase() === "lit"` (or toUpperCase) as membership of x in the
   * per-character preimage of the literal, e.g. [hH][tT]...; Z3 solves this
   * far better than the seq.map term. Null if the operands do not fit.
   */
  #caseEq(mapped: number, lit: number): string | null {
    const m = this.trace.nodes[mapped];
    const l = this.trace.nodes[lit];
    if (!m || !l || (m[0] !== SymOp.LOWER && m[0] !== SymOp.UPPER) || l[0] !== SymOp.STR) return null;
    const text = this.trace.strs?.[toNumber(l[4] as SymNumber)];
    if (text === undefined) return null;
    const lower = m[0] === SymOp.LOWER;
    const parts: string[] = [];
    for (let i = 0; i < text.length; i++) {
      const c = text.charCodeAt(i);
      const isLower = c >= 97 && c <= 122;
      const isUpper = c >= 65 && c <= 90;
      // the mapping never produces the other case
      if ((lower && isUpper) || (!lower && isLower)) return "false";
      const one = (x: number) => `(str.to_re ${strLit(String.fromCharCode(x))})`;
      parts.push(isLower || isUpper ? `(re.union ${one(c)} ${one(lower ? c - 32 : c + 32)})` : one(c));
    }
    const re = parts.length === 0 ? '(str.to_re "")' : parts.length === 1 ? parts[0]! : `(re.++ ${parts.join(" ")})`;
    return `(str.in_re ${this.#str(this.term(m[2]))} ${re})`;
  }

  #build(id: number): Term {
    const n = this.trace.nodes[id];
    if (!n) throw new Unsupported(`missing node ${id}`);
    const [op, kind, a, b, c] = n;
    switch (op) {
      case SymOp.VAR: {
        const v = this.trace.vars[a];
        if (!v) throw new Unsupported(`missing var ${a}`);
        const sort: Sort = v.kind === SymKind.BOOL ? "Bool" : v.kind === SymKind.STR ? "String" : this.numberSort;
        return { s: smtVarName(v.name), sort };
      }
      case SymOp.NUM:
        return numLit(toNumber(c), this.numberSort);
      case SymOp.BOOL:
        return { s: toNumber(c) ? "true" : "false", sort: "Bool" };
      case SymOp.ADD:
      case SymOp.SUB:
      case SymOp.MUL: {
        if (op === SymOp.ADD) {
          const ta = this.term(a);
          const tb = this.term(b);
          if (ta.sort === "String" || tb.sort === "String") {
            return { s: `(str.++ ${this.toStr(ta)} ${this.toStr(tb)})`, sort: "String" };
          }
        }
        const [x, y, sort] = this.unify(this.term(a), this.term(b));
        const f =
          sort === "BV"
            ? op === SymOp.ADD ? "bvadd" : op === SymOp.SUB ? "bvsub" : "bvmul"
            : op === SymOp.ADD ? "+" : op === SymOp.SUB ? "-" : "*";
        return { s: `(${f} ${x.s} ${y.s})`, sort };
      }
      case SymOp.DIV: {
        const x = this.toReal(this.term(a));
        const y = this.toReal(this.term(b));
        return { s: `(/ ${x.s} ${y.s})`, sort: "Real" };
      }
      case SymOp.MOD: {
        const [x, y, sort] = this.unify(this.term(a), this.term(b));
        // JS %: result takes the sign of the dividend (= bvsrem)
        if (sort === "BV") return { s: `(bvsrem ${x.s} ${y.s})`, sort: "BV" };
        if (sort !== "Int") throw new Unsupported("% on non-integers");
        return {
          s: `(ite (>= ${x.s} 0) (mod ${x.s} (abs ${y.s})) (- (mod (- ${x.s}) (abs ${y.s}))))`,
          sort: "Int",
        };
      }
      case SymOp.POW: {
        const bn = this.trace.nodes[b];
        if (!bn || bn[0] !== SymOp.NUM) throw new Unsupported("** with symbolic exponent");
        const e = toNumber(bn[4]);
        if (!Number.isInteger(e) || e < 0 || e > 8) throw new Unsupported(`** ${e}`);
        const x = this.toNum(this.term(a));
        if (e === 0) return numLit(1, this.numberSort);
        const f = x.sort === "BV" ? "bvmul" : "*";
        return { s: e === 1 ? x.s : `(${f} ${Array(e).fill(x.s).join(" ")})`, sort: x.sort };
      }
      case SymOp.NEG: {
        const x = this.toNum(this.term(a));
        return { s: x.sort === "BV" ? `(bvneg ${x.s})` : `(- ${x.s})`, sort: x.sort };
      }
      case SymOp.TONUM:
        return this.toNum(this.term(a));
      case SymOp.BNOT:
        return this.#fromInt32(`(bvnot ${this.#int32(this.term(a))})`);
      case SymOp.SHL:
      case SymOp.SAR:
      case SymOp.SHR: {
        const x = this.#int32(this.term(a));
        const y = `(bvand ${this.#int32(this.term(b))} #x0000001f)`;
        if (op === SymOp.SHR) return this.#fromUint32(`(bvlshr ${x} ${y})`);
        return this.#fromInt32(`(${op === SymOp.SHL ? "bvshl" : "bvashr"} ${x} ${y})`);
      }
      case SymOp.BAND:
      case SymOp.BOR:
      case SymOp.BXOR: {
        const f = op === SymOp.BAND ? "bvand" : op === SymOp.BOR ? "bvor" : "bvxor";
        return this.#fromInt32(`(${f} ${this.#int32(this.term(a))} ${this.#int32(this.term(b))})`);
      }
      case SymOp.LT:
      case SymOp.LE:
      case SymOp.GT:
      case SymOp.GE: {
        const ta = this.term(a);
        const tb = this.term(b);
        if (ta.sort === "String" && tb.sort === "String") {
          const [l, r] = op === SymOp.LT || op === SymOp.LE ? [ta.s, tb.s] : [tb.s, ta.s];
          return { s: `(${op === SymOp.LT || op === SymOp.GT ? "str.<" : "str.<="} ${l} ${r})`, sort: "Bool" };
        }
        const [x, y, sort] = this.unify(ta, tb);
        const f =
          sort === "BV"
            ? op === SymOp.LT ? "bvslt" : op === SymOp.LE ? "bvsle" : op === SymOp.GT ? "bvsgt" : "bvsge"
            : op === SymOp.LT ? "<" : op === SymOp.LE ? "<=" : op === SymOp.GT ? ">" : ">=";
        return { s: `(${f} ${x.s} ${y.s})`, sort: "Bool" };
      }
      case SymOp.EQ:
      case SymOp.NE:
      case SymOp.SEQ:
      case SymOp.SNE: {
        const ta = this.term(a);
        const tb = this.term(b);
        const strict = op === SymOp.SEQ || op === SymOp.SNE;
        const neg = op === SymOp.NE || op === SymOp.SNE;
        let eq: string;
        const isStr = (t: Term) => t.sort === "String";
        const caseEq = isStr(ta) && isStr(tb) ? (this.#caseEq(a, b) ?? this.#caseEq(b, a)) : null;
        if (ta.sort === "Bool" && tb.sort === "Bool") eq = `(= ${ta.s} ${tb.s})`;
        else if (caseEq) eq = caseEq;
        else if (isStr(ta) && isStr(tb)) eq = `(= ${ta.s} ${tb.s})`;
        else if (strict && (ta.sort === "Bool") !== (tb.sort === "Bool")) eq = "false";
        else if (strict && isStr(ta) !== isStr(tb)) eq = "false";
        else {
          const [x, y] = this.unify(ta, tb);
          eq = `(= ${x.s} ${y.s})`;
        }
        return { s: neg ? `(not ${eq})` : eq, sort: "Bool" };
      }
      case SymOp.LNOT:
        return { s: `(not ${this.toBool(this.term(a))})`, sort: "Bool" };

      // ---- strings ----
      case SymOp.STR: {
        const str = this.trace.strs?.[toNumber(c as SymNumber)];
        if (str === undefined) throw new Unsupported(`missing string ${String(c)}`);
        return { s: strLit(str), sort: "String" };
      }
      case SymOp.STRLEN:
        if (this.numberSort === "BV") throw new Unsupported("string length in bit-vector mode");
        return { s: `(str.len ${this.#str(this.term(a))})`, sort: "Int" };
      case SymOp.STRAT:
      case SymOp.STRIDX:
        return { s: `(str.at ${this.#str(this.term(a))} ${this.#int(this.term(b))})`, sort: "String" };
      case SymOp.ISDIGITS:
        return { s: `(str.in_re ${this.#str(this.term(a))} (re.+ (re.range "0" "9")))`, sort: "Bool" };
      case SymOp.AT: {
        const str = this.#str(this.term(a));
        const i = this.#int(this.term(b));
        return { s: `(str.at ${str} ${ite(intLt(i, "0"), intAdd(`(str.len ${str})`, i), i)})`, sort: "String" };
      }
      case SymOp.CHARCODE:
        return {
          s: `(str.to_code (str.at ${this.#str(this.term(a))} ${this.#int(this.term(b))}))`,
          sort: "Int",
        };
      case SymOp.INDEXOF: {
        const [t, from] = this.#pair(b);
        const f = this.#int(from);
        return {
          s: `(str.indexof ${this.#str(this.term(a))} ${this.#str(t)} ${ite(intLt(f, "0"), "0", f)})`,
          sort: "Int",
        };
      }
      case SymOp.LASTINDEXOF: {
        // r = the last match starting at or before `from`, as a constant
        // defined by: no match in the searched prefix and r = -1, or a match
        // at r and none after it (standard SMT-LIB, so every solver takes it)
        const [t, from] = this.#pair(b);
        const s = this.#str(this.term(a));
        const ts = this.#str(t);
        const f = this.#int(from);
        const len = `(str.len ${s})`;
        const tl = `(str.len ${ts})`;
        const p = f === len ? s : `(str.substr ${s} 0 ${intAdd(ite(intLt(f, "0"), "0", f), tl)})`;
        const clampedFrom = ite(intLt(f, "0"), "0", ite(intLt(len, f), len, f));
        const r = this.#auxConst("Int", (r) =>
          `(ite (= ${tl} 0) (= ${r} ${clampedFrom}) (or (and (= ${r} (- 1)) (not (str.contains ${p} ${ts}))) ` +
          `(and (>= ${r} 0) (= (str.substr ${p} ${r} ${tl}) ${ts}) (not (str.contains (str.substr ${p} (+ ${r} 1) (str.len ${p})) ${ts})))))`,
        );
        return { s: r, sort: "Int" };
      }
      case SymOp.LOWER:
      case SymOp.UPPER: {
        // ASCII case mapping per character (non-ASCII letters are left as is;
        // a run that differs shows up as a divergence)
        const [lo, hi, d] = op === SymOp.LOWER ? [65, 90, "bvadd"] : [97, 122, "bvsub"];
        const f = `(lambda ((c Unicode)) (ite (and (char.<= (_ Char ${lo}) c) (char.<= c (_ Char ${hi}))) (char.from_bv (${d} (char.to_bv c) (_ bv32 18))) c))`;
        return { s: `(seq.map ${f} ${this.#str(this.term(a))})`, sort: "String" };
      }
      case SymOp.RETEST: {
        const pair = this.trace.nodes[b];
        const pat = pair && this.trace.nodes[pair[2]];
        const fl = pair && this.trace.nodes[pair[3]];
        if (!pat || pat[0] !== SymOp.STR || !fl || fl[0] !== SymOp.NUM) throw new Unsupported("malformed regex test");
        const src = this.trace.strs?.[toNumber(pat[4] as SymNumber)];
        if (src === undefined) throw new Unsupported("missing regex source");
        try {
          return { s: regexTestTerm(this.#str(this.term(a)), src, toNumber(fl[4] as SymNumber)), sort: "Bool" };
        } catch (e) {
          if (e instanceof RegexUnsupported) throw new Unsupported(e.message);
          throw e;
        }
      }
      case SymOp.INCLUDES:
        return { s: `(str.contains ${this.#str(this.term(a))} ${this.#str(this.term(b))})`, sort: "Bool" };
      case SymOp.STARTS:
        return { s: `(str.prefixof ${this.#str(this.term(b))} ${this.#str(this.term(a))})`, sort: "Bool" };
      case SymOp.ENDS:
        return { s: `(str.suffixof ${this.#str(this.term(b))} ${this.#str(this.term(a))})`, sort: "Bool" };
      case SymOp.SLICE:
      case SymOp.SUBSTRING: {
        const str = this.#str(this.term(a));
        const [ta, tb] = this.#pair(b);
        const x = this.#int(ta);
        const y = this.#int(tb);
        const len = `(str.len ${str})`;
        // (str.substr s i n) is "" when i >= len or n <= 0 and stops at the
        // end of s, which is JS's clamping to len for non-negative bounds.
        if (op === SymOp.SLICE) {
          // negative indexes count from the end (clamped at 0)
          const norm = (v: string) => {
            const fromEnd = intAdd(len, v);
            return ite(intLt(v, "0"), ite(intLt(fromEnd, "0"), "0", fromEnd), v);
          };
          const st = norm(x);
          const en = norm(y);
          return { s: `(str.substr ${str} ${st} ${intSub(en, st)})`, sort: "String" };
        }
        // substring: clamp to [0, len], then order the two ends
        const clamp = (v: string) => ite(intLt(v, "0"), "0", ite(intLt(len, v), len, v));
        const cx = clamp(x);
        const cy = clamp(y);
        if (cx === "0") return { s: `(str.substr ${str} 0 ${cy})`, sort: "String" };
        const lo = ite(`(<= ${cx} ${cy})`, cx, cy);
        const hi = ite(`(<= ${cx} ${cy})`, cy, cx);
        return { s: `(str.substr ${str} ${lo} ${intSub(hi, lo)})`, sort: "String" };
      }
      case SymOp.TOSTR:
        return { s: this.toStr(this.term(a)), sort: "String" };
      case SymOp.FROMCHARCODE: {
        const read = this.trace.nodes[a];
        // of the code read at a position of a string: that character
        if (read && read[0] === SymOp.CHARCODE) {
          return { s: `(str.at ${this.#str(this.term(read[2]))} ${this.#int(this.term(read[3]))})`, sort: "String" };
        }
        return { s: `(str.from_code ${this.#uint16(this.term(a))})`, sort: "String" };
      }
      case SymOp.STRTOINT:
      case SymOp.PARSEINT:
        if (this.numberSort === "BV") throw new Unsupported("string to number in bit-vector mode");
        return { s: `(str.to_int ${this.#str(this.term(a))})`, sort: "Int" };

      // ---- Math ----
      case SymOp.FLOOR:
      case SymOp.CEIL:
      case SymOp.TRUNC: {
        const x = this.toNum(this.term(a));
        if (x.sort !== "Real") return x; // integers are their own floor
        if (op === SymOp.FLOOR) return { s: `(to_int ${x.s})`, sort: "Int" };
        if (op === SymOp.CEIL) return { s: `(- (to_int (- ${x.s})))`, sort: "Int" };
        return { s: `(ite (>= ${x.s} 0.0) (to_int ${x.s}) (- (to_int (- ${x.s}))))`, sort: "Int" };
      }
      case SymOp.ABS: {
        const x = this.toNum(this.term(a));
        if (x.sort === "BV") return { s: `(ite (bvslt ${x.s} (_ bv0 64)) (bvneg ${x.s}) ${x.s})`, sort: "BV" };
        if (x.sort === "Int") return { s: `(abs ${x.s})`, sort: "Int" };
        return { s: `(ite (< ${x.s} 0.0) (- ${x.s}) ${x.s})`, sort: "Real" };
      }
      case SymOp.MIN:
      case SymOp.MAX: {
        const [x, y, sort] = this.unify(this.term(a), this.term(b));
        const lt = sort === "BV" ? `(bvslt ${x.s} ${y.s})` : `(< ${x.s} ${y.s})`;
        return { s: op === SymOp.MIN ? `(ite ${lt} ${x.s} ${y.s})` : `(ite ${lt} ${y.s} ${x.s})`, sort };
      }
      default:
        throw new Unsupported(`op ${op as number} (kind ${kind})`);
    }
  }
}
