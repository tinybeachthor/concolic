// QF_BV to CNF, for SAT solvers. Takes the SMT-LIB text of a bit-vector
// query (declare-const, define-fun and assert commands over Bool and BitVec)
// and builds a circuit of and / xor / ite gates, Tseitin-encoded into DIMACS
// clauses. Gates are constant folded and shared, so a repeated subterm costs
// nothing. Supports what bvenc.ts and the bit-vector mode of sym.ts emit.
import { parseSExprs, type SExpr } from "./solver.ts";

/** the query uses something outside the supported bit-vector fragment */
export class BitblastUnsupported extends Error {}

const unsupported = (what: string): never => {
  throw new BitblastUnsupported(what);
};

/** a CNF literal: a variable number, negated by its sign */
export type Lit = number;

/** variable 1 is constrained to be true */
const TRUE: Lit = 1;
const FALSE: Lit = -1;

/** a term: one literal (Bool) or the bits of a vector, least significant first */
type Val = Lit | Lit[];

interface Scope {
  vals: Map<string, Val>;
  parent?: Scope;
}

export class BitBlaster {
  #nvars = 1;
  /** clauses in DIMACS text, one line each */
  #clauses: string[] = [`${TRUE} 0\n`];
  /** gates already built, by operator and operands */
  #gates = new Map<string, Lit>();
  #divs = new Map<string, { q: Lit[]; r: Lit[] }>();
  /** top-level symbols; an Error marks one whose definition is unsupported */
  #globals = new Map<string, Val | BitblastUnsupported>();
  /** asserted among the declarations: in force for every check */
  #hard: Lit[] = [];

  /** a `declare-const`, `define-fun` or `assert` command */
  command(text: string): void {
    for (const c of parseSExprs(text)) {
      if (!Array.isArray(c)) unsupported(`command ${c}`);
      const [head, a, b, , d] = c as SExpr[];
      if (head === "assert") this.#hard.push(this.#bool(a!));
      else if (head === "declare-const") this.#global(a as string, () => this.#fresh(b!));
      else if (head === "define-fun") {
        if (!Array.isArray(b) || b.length) unsupported("define-fun with parameters");
        this.#global(a as string, () => this.#eval(d!));
      } else unsupported(`command ${String(head)}`);
    }
  }

  /** the literal that is true exactly when `assertion` holds */
  assertion(assertion: string): Lit {
    return this.#bool(parseSExprs(assertion)[0]!);
  }

  /** the formula "every literal in `assumed` holds", with all definitions */
  dimacs(assumed: Lit[]): { text: string; vars: number; clauses: number } {
    const units = [...this.#hard, ...assumed].map((l) => `${l} 0\n`);
    const clauses = this.#clauses.length + units.length;
    return { text: `p cnf ${this.#nvars} ${clauses}\n${this.#clauses.join("")}${units.join("")}`, vars: this.#nvars, clauses };
  }

  /**
   * The value of declared symbol `name` under an assignment: a boolean, or a
   * vector read as signed two's complement (as solver models are).
   */
  value(name: string, assigned: (variable: number) => boolean): boolean | number | undefined {
    const v = this.#globals.get(name);
    if (v === undefined || v instanceof BitblastUnsupported) return undefined;
    const holds = (l: Lit) => (l > 0 ? assigned(l) : !assigned(-l));
    // constants need no assignment
    const bit = (l: Lit) => (l === TRUE ? true : l === FALSE ? false : holds(l));
    if (!Array.isArray(v)) return bit(v);
    let n = 0n;
    for (let i = v.length - 1; i >= 0; i--) n = (n << 1n) | (bit(v[i]!) ? 1n : 0n);
    return Number(BigInt.asIntN(v.length, n));
  }

  /** binds a top-level symbol; unsupported definitions fail only when used */
  #global(name: string, build: () => Val): void {
    try {
      this.#globals.set(name, build());
    } catch (e) {
      if (!(e instanceof BitblastUnsupported)) throw e;
      this.#globals.set(name, e);
    }
  }

  #fresh(sort: SExpr): Val {
    if (sort === "Bool") return this.#var();
    if (Array.isArray(sort) && sort[0] === "_" && sort[1] === "BitVec") {
      return Array.from({ length: Number(sort[2]) }, () => this.#var());
    }
    return unsupported(`sort ${JSON.stringify(sort)}`);
  }

  // ---- gates -------------------------------------------------------------

  #var(): Lit {
    return ++this.#nvars;
  }

  #clause(...lits: Lit[]): void {
    this.#clauses.push(`${lits.join(" ")} 0\n`);
  }

  #gate(key: string, define: (out: Lit) => void): Lit {
    let g = this.#gates.get(key);
    if (g === undefined) {
      g = this.#var();
      define(g);
      this.#gates.set(key, g);
    }
    return g;
  }

  #and(a: Lit, b: Lit): Lit {
    if (a === FALSE || b === FALSE || a === -b) return FALSE;
    if (a === TRUE || a === b) return b;
    if (b === TRUE) return a;
    if (a > b) [a, b] = [b, a];
    return this.#gate(`&${a},${b}`, (o) => {
      this.#clause(-o, a);
      this.#clause(-o, b);
      this.#clause(o, -a, -b);
    });
  }

  #or(a: Lit, b: Lit): Lit {
    return -this.#and(-a, -b);
  }

  #xor(a: Lit, b: Lit): Lit {
    if (a === TRUE) return -b;
    if (a === FALSE) return b;
    if (b === TRUE) return -a;
    if (b === FALSE) return a;
    if (a === b) return FALSE;
    if (a === -b) return TRUE;
    // negations move to the output
    const sign = (a < 0) !== (b < 0) ? -1 : 1;
    let x = Math.abs(a);
    let y = Math.abs(b);
    if (x > y) [x, y] = [y, x];
    return (
      sign *
      this.#gate(`^${x},${y}`, (o) => {
        this.#clause(-o, x, y);
        this.#clause(-o, -x, -y);
        this.#clause(o, -x, y);
        this.#clause(o, x, -y);
      })
    );
  }

  /** c ? t : e */
  #ite(c: Lit, t: Lit, e: Lit): Lit {
    if (c === TRUE || t === e) return t;
    if (c === FALSE) return e;
    if (c < 0) [c, t, e] = [-c, e, t];
    if (t === TRUE || t === c) return this.#or(c, e);
    if (t === FALSE || t === -c) return this.#and(-c, e);
    if (e === TRUE || e === -c) return this.#or(-c, t);
    if (e === FALSE || e === c) return this.#and(c, t);
    if (t === -e) return this.#xor(c, e);
    return this.#gate(`?${c},${t},${e}`, (o) => {
      this.#clause(-c, -t, o);
      this.#clause(-c, t, -o);
      this.#clause(c, -e, o);
      this.#clause(c, e, -o);
      // redundant, but they propagate when c is still open
      this.#clause(-t, -e, o);
      this.#clause(t, e, -o);
    });
  }

  // ---- circuits ------------------------------------------------------------

  /** a + b + carry, and the carry out */
  #add(a: Lit[], b: Lit[], carry: Lit = FALSE): { sum: Lit[]; carry: Lit } {
    const sum = a.map((x, i) => {
      const y = b[i]!;
      const half = this.#xor(x, y);
      const s = this.#xor(half, carry);
      carry = this.#or(this.#and(x, y), this.#and(half, carry));
      return s;
    });
    return { sum, carry };
  }

  /** a - b; the carry out is set when a >= b (unsigned) */
  #sub(a: Lit[], b: Lit[]): { sum: Lit[]; carry: Lit } {
    return this.#add(a, b.map((x) => -x), TRUE);
  }

  #neg(a: Lit[]): Lit[] {
    return this.#add(a.map((x) => -x), a.map(() => FALSE), TRUE).sum;
  }

  #mux(c: Lit, t: Lit[], e: Lit[]): Lit[] {
    return t.map((x, i) => this.#ite(c, x, e[i]!));
  }

  #mul(a: Lit[], b: Lit[]): Lit[] {
    // the operand with more constant bits selects the partial products
    const constants = (v: Lit[]) => v.filter((l) => l === TRUE || l === FALSE).length;
    if (constants(a) > constants(b)) [a, b] = [b, a];
    let acc: Lit[] = a.map(() => FALSE);
    b.forEach((bit, i) => {
      if (bit === FALSE) return;
      const partial = a.map((_, j) => (j < i ? FALSE : this.#and(bit, a[j - i]!)));
      acc = this.#add(acc, partial).sum;
    });
    return acc;
  }

  /**
   * Unsigned quotient and remainder by restoring division. Division by zero
   * comes out as SMT-LIB defines it: quotient all ones, remainder a.
   */
  #divide(a: Lit[], b: Lit[]): { q: Lit[]; r: Lit[] } {
    const key = `${a.join()}/${b.join()}`;
    let d = this.#divs.get(key);
    if (d) return d;
    const divisor = [...b, FALSE];
    const q: Lit[] = new Array(a.length);
    // one bit wider than the operands: the shifted remainder can exceed them
    let r: Lit[] = divisor.map(() => FALSE);
    for (let i = a.length - 1; i >= 0; i--) {
      r = [a[i]!, ...r.slice(0, -1)];
      const diff = this.#sub(r, divisor);
      q[i] = diff.carry;
      r = this.#mux(diff.carry, diff.sum, r);
    }
    d = { q, r: r.slice(0, a.length) };
    this.#divs.set(key, d);
    return d;
  }

  #signedDivide(op: string, a: Lit[], b: Lit[]): Lit[] {
    const sa = a[a.length - 1]!;
    const sb = b[b.length - 1]!;
    const abs = (v: Lit[], sign: Lit) => this.#mux(sign, this.#neg(v), v);
    const { q, r } = this.#divide(abs(a, sa), abs(b, sb));
    // the remainder takes the sign of the dividend
    return op === "bvsrem" ? abs(r, sa) : abs(q, this.#xor(sa, sb));
  }

  /** barrel shifter */
  #shift(op: string, a: Lit[], by: Lit[]): Lit[] {
    const w = a.length;
    const fill = op === "bvashr" ? a[w - 1]! : FALSE;
    const left = op === "bvshl";
    let r = a;
    // set when the amount has a bit worth the whole width or more
    let over: Lit = FALSE;
    by.forEach((bit, k) => {
      const n = 2 ** k;
      if (n >= w) {
        over = this.#or(over, bit);
        return;
      }
      const moved = r.map((_, i) => {
        const j = left ? i - n : i + n;
        return j >= 0 && j < w ? r[j]! : fill;
      });
      r = this.#mux(bit, moved, r);
    });
    return r.map((x) => this.#ite(over, fill, x));
  }

  /** a < b, unsigned: the highest differing bit decides */
  #ult(a: Lit[], b: Lit[]): Lit {
    return a.reduce((lt, x, i) => this.#ite(this.#xor(x, b[i]!), b[i]!, lt), FALSE);
  }

  /** signed order is unsigned order with the sign bits flipped */
  #slt(a: Lit[], b: Lit[]): Lit {
    const flip = (v: Lit[]) => [...v.slice(0, -1), -v[v.length - 1]!];
    return this.#ult(flip(a), flip(b));
  }

  #eq(a: Val, b: Val): Lit {
    if (!Array.isArray(a) || !Array.isArray(b)) {
      if (Array.isArray(a) || Array.isArray(b)) return unsupported("comparison of Bool and bit-vector");
      return -this.#xor(a, b);
    }
    if (a.length !== b.length) return unsupported("comparison of different widths");
    return a.reduce((acc, x, i) => this.#and(acc, -this.#xor(x, b[i]!)), TRUE);
  }

  // ---- terms ---------------------------------------------------------------

  #bool(e: SExpr, scope?: Scope): Lit {
    const v = this.#eval(e, scope);
    return Array.isArray(v) ? unsupported("bit-vector where Bool is expected") : v;
  }

  #bits(e: SExpr, scope?: Scope): Lit[] {
    const v = this.#eval(e, scope);
    return Array.isArray(v) ? v : unsupported("Bool where a bit-vector is expected");
  }

  #symbol(name: string, scope?: Scope): Val {
    for (let s = scope; s; s = s.parent) {
      const v = s.vals.get(name);
      if (v !== undefined) return v;
    }
    const g = this.#globals.get(name);
    if (g instanceof BitblastUnsupported) throw g;
    if (g !== undefined) return g;
    if (name === "true") return TRUE;
    if (name === "false") return FALSE;
    if (name.startsWith("#x")) return constant(BigInt("0x" + name.slice(2)), (name.length - 2) * 4);
    if (name.startsWith("#b")) return constant(BigInt("0b" + name.slice(2)), name.length - 2);
    return unsupported(`symbol ${name}`);
  }

  #eval(e: SExpr, scope?: Scope): Val {
    if (typeof e === "string") return this.#symbol(e, scope);
    const [head, ...args] = e;
    // (_ bvN W)
    if (head === "_") {
      const [name, width] = args as string[];
      if (!/^bv\d+$/.test(name!)) return unsupported(`indexed ${name}`);
      return constant(BigInt(name!.slice(2)), Number(width));
    }
    if (head === "let") {
      const [bindings, body] = args as [[string, SExpr][], SExpr];
      const vals = new Map(bindings.map(([n, t]) => [n, this.#eval(t, scope)] as const));
      return this.#eval(body, { vals, parent: scope });
    }
    if (Array.isArray(head)) {
      const [u, op, i, j] = head as string[];
      if (u !== "_" || args.length !== 1) return unsupported(`application of ${JSON.stringify(head)}`);
      if (op !== "extract" && op !== "sign_extend" && op !== "zero_extend") return unsupported(String(op));
      const x = this.#bits(args[0]!, scope);
      if (op === "extract") return x.slice(Number(j), Number(i) + 1);
      const top = op === "sign_extend" ? x[x.length - 1]! : FALSE;
      return [...x, ...new Array<Lit>(Number(i)).fill(top)];
    }
    const op = head as string;
    const bools = () => args.map((a) => this.#bool(a, scope));
    const vectors = () => {
      const vs = args.map((a) => this.#bits(a, scope));
      if (vs.some((v) => v.length !== vs[0]!.length)) unsupported(`${op} of different widths`);
      return vs;
    };
    const bitwise = (f: (x: Lit, y: Lit) => Lit) => vectors().reduce((a, b) => a.map((x, i) => f(x, b[i]!)));
    const compare = (lt: (a: Lit[], b: Lit[]) => Lit, swap: boolean, negate: boolean) => {
      const [a, b] = vectors() as [Lit[], Lit[]];
      const r = swap ? lt(b, a) : lt(a, b);
      return negate ? -r : r;
    };
    const ult = (a: Lit[], b: Lit[]) => this.#ult(a, b);
    const slt = (a: Lit[], b: Lit[]) => this.#slt(a, b);
    switch (op) {
      case "not": return -this.#bool(args[0]!, scope);
      case "and": return bools().reduce((a, b) => this.#and(a, b), TRUE);
      case "or": return bools().reduce((a, b) => this.#or(a, b), FALSE);
      case "xor": return bools().reduce((a, b) => this.#xor(a, b));
      case "=>": return bools().reduceRight((b, a) => this.#or(-a, b));
      case "=": {
        const vs = args.map((a) => this.#eval(a, scope));
        return vs.slice(1).reduce<Lit>((acc, v, i) => this.#and(acc, this.#eq(vs[i]!, v)), TRUE);
      }
      case "distinct": {
        const vs = args.map((a) => this.#eval(a, scope));
        let r: Lit = TRUE;
        for (let i = 0; i < vs.length; i++) for (let j = i + 1; j < vs.length; j++) r = this.#and(r, -this.#eq(vs[i]!, vs[j]!));
        return r;
      }
      case "ite": {
        const c = this.#bool(args[0]!, scope);
        const t = this.#eval(args[1]!, scope);
        const f = this.#eval(args[2]!, scope);
        if (Array.isArray(t) && Array.isArray(f) && t.length === f.length) return this.#mux(c, t, f);
        if (!Array.isArray(t) && !Array.isArray(f)) return this.#ite(c, t, f);
        return unsupported("ite branches of different sorts");
      }
      case "concat": return args.map((a) => this.#bits(a, scope)).reduceRight((low, high) => [...low, ...high]);
      case "bvnot": return this.#bits(args[0]!, scope).map((x) => -x);
      case "bvneg": return this.#neg(this.#bits(args[0]!, scope));
      case "bvand": return bitwise((x, y) => this.#and(x, y));
      case "bvor": return bitwise((x, y) => this.#or(x, y));
      case "bvxor": return bitwise((x, y) => this.#xor(x, y));
      case "bvadd": return vectors().reduce((a, b) => this.#add(a, b).sum);
      case "bvsub": return vectors().reduce((a, b) => this.#sub(a, b).sum);
      case "bvmul": return vectors().reduce((a, b) => this.#mul(a, b));
      case "bvudiv": return vectors().reduce((a, b) => this.#divide(a, b).q);
      case "bvurem": return vectors().reduce((a, b) => this.#divide(a, b).r);
      case "bvsdiv":
      case "bvsrem": return vectors().reduce((a, b) => this.#signedDivide(op, a, b));
      case "bvshl":
      case "bvlshr":
      case "bvashr": return vectors().reduce((a, b) => this.#shift(op, a, b));
      case "bvult": return compare(ult, false, false);
      case "bvugt": return compare(ult, true, false);
      case "bvule": return compare(ult, true, true);
      case "bvuge": return compare(ult, false, true);
      case "bvslt": return compare(slt, false, false);
      case "bvsgt": return compare(slt, true, false);
      case "bvsle": return compare(slt, true, true);
      case "bvsge": return compare(slt, false, true);
      default: return unsupported(`operator ${op}`);
    }
  }
}

function constant(v: bigint, width: number): Lit[] {
  return Array.from({ length: width }, (_, i) => ((v >> BigInt(i)) & 1n ? TRUE : FALSE));
}
