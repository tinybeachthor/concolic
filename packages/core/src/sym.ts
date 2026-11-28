// Symbolic traces produced by the patched engine, and their translation to
// SMT-LIB for Z3. Mirrors engine/sym/sym.h.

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

export class SmtTranslator {
  readonly trace: SymTrace;
  readonly numberSort: NumberSort;
  #memo = new Map<number, Term | Unsupported>();

  constructor(trace: SymTrace, numberSort: NumberSort = "Int") {
    this.trace = trace;
    this.numberSort = numberSort;
  }

  #numSortDecl(): string {
    return this.numberSort === "BV" ? "(_ BitVec 64)" : this.numberSort;
  }

  /** declarations for every input variable in the trace */
  declarations(): string[] {
    return this.trace.vars.map(
      (v) =>
        `(declare-const ${smtVarName(v.name)} ${
          v.kind === SymKind.BOOL ? "Bool" : v.kind === SymKind.STR ? "String" : this.#numSortDecl()
        })`,
    );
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

  /** SMT boolean for "branch condition `node` evaluated to `taken`", or null */
  branch(node: number, taken: boolean): string | null {
    try {
      const b = this.toBool(this.term(node));
      return taken ? b : `(not ${b})`;
    } catch (e) {
      if (e instanceof Unsupported) return null;
      throw e;
    }
  }

  term(id: number): Term {
    const m = this.#memo.get(id);
    if (m instanceof Unsupported) throw m;
    if (m) return m;
    try {
      const t = this.#build(id);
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
        if (ta.sort === "Bool" && tb.sort === "Bool") eq = `(= ${ta.s} ${tb.s})`;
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
        return { s: `(str.at ${str} (ite (< ${i} 0) (+ (str.len ${str}) ${i}) ${i}))`, sort: "String" };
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
          s: `(str.indexof ${this.#str(this.term(a))} ${this.#str(t)} (ite (< ${f} 0) 0 ${f}))`,
          sort: "Int",
        };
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
        let st: string;
        let en: string;
        if (op === SymOp.SLICE) {
          // negative indexes count from the end; both clamp to [0, len]
          const norm = (v: string) => `(ite (< ${v} 0) (ite (< (+ ${len} ${v}) 0) 0 (+ ${len} ${v})) (ite (> ${v} ${len}) ${len} ${v}))`;
          st = norm(x);
          en = norm(y);
        } else {
          // clamp to [0, len], then order the two ends
          const clamp = (v: string) => `(ite (< ${v} 0) 0 (ite (> ${v} ${len}) ${len} ${v}))`;
          const cx = clamp(x);
          const cy = clamp(y);
          st = `(ite (<= ${cx} ${cy}) ${cx} ${cy})`;
          en = `(ite (<= ${cx} ${cy}) ${cy} ${cx})`;
        }
        return { s: `(str.substr ${str} ${st} (ite (> ${en} ${st}) (- ${en} ${st}) 0))`, sort: "String" };
      }
      case SymOp.TOSTR:
        return { s: this.toStr(this.term(a)), sort: "String" };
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
