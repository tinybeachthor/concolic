// Contradictions between terms the per-variable refinements cannot capture.
//
// Every compound term (a position found by indexOf, a character code, the
// length of a slice) is taken as an unknown value of its own, identified by
// its SMT text. What the path says about such values is then checked in three
// small theories: differences of integers (x - y <= k, closed under chains),
// equality of strings, and the truth of whole conditions. Forgetting how a
// term is computed only adds models, so a contradiction found here holds for
// the real constraints: an unsat proof, independent of size bounds. Finding
// none says nothing.
import { smtVarName, SymKind, SymOp, toNumber, Unsupported, type SmtTranslator, type SymNode, type SymNumber } from "./sym.ts";

/** a branch condition and which way it went */
export interface Condition {
  node: number;
  taken: boolean;
}

/** an equality pinning a variable to a value */
export interface Binding {
  name: string;
  value: number | boolean | string;
}

/** -Infinity and Infinity where unbounded */
export interface Bounds {
  lo: number;
  hi: number;
}

/** a numeric variable's range, from the schema */
export interface Range {
  name: string;
  lo?: number;
  hi?: number;
}

/**
 * Larger constants are left to the solver. With at most MAX_UNKNOWNS terms,
 * sums of bounds stay exact in doubles.
 */
const MAX_CONST = 2 ** 40;
const MAX_UNKNOWNS = 2 ** 12;
/** the largest code str.to_code returns */
const MAX_CODE = 196_607;
/** shortest-path searches spent on disequalities per query */
const MAX_SOURCES = 64;

const ZERO = 0;

type Cmp = "<" | "<=" | ">" | ">=" | "=" | "!=";
const NEGATE: Record<Cmp, Cmp> = { "<": ">=", "<=": ">", ">": "<=", ">=": "<", "=": "!=", "!=": "=" };
const COMPARE: Record<number, Cmp> = { [SymOp.LT]: "<", [SymOp.LE]: "<=", [SymOp.GT]: ">", [SymOp.GE]: ">=" };

/** a numeric term as unknown value `at` (ZERO: none) plus a constant */
type Side = { at: number; off: number };

class Facts {
  /** unsat found */
  contradiction = false;
  #tr: SmtTranslator;
  // integers: edges[y] holds [x, w] for x - y <= w
  #ids = new Map<string, number>();
  #edges: [number, number][][] = [[]];
  #distinct: [number, number, number][] = [];
  /** unknown lengths, by the string term's text */
  #lengths = new Map<string, number>();
  // strings: classes of equal terms, at most one literal each
  #parent = new Map<string, string>();
  #literal = new Map<string, string>();
  #unequal: [string, string][] = [];
  /** truth of conditions, by SMT text */
  #truth = new Map<string, boolean>();

  constructor(tr: SmtTranslator) {
    this.#tr = tr;
  }

  condition({ node, taken }: Condition): void {
    const nodes = this.#tr.trace.nodes;
    let n = nodes[node];
    while (n && n[0] === SymOp.LNOT) {
      node = n[2];
      n = nodes[node];
      taken = !taken;
    }
    if (!n || this.contradiction) return;
    const [op, , a, b] = n;
    try {
      const whole = this.#tr.branch(node, true);
      if (whole !== null) this.#assume(whole, taken);
      const cmp = COMPARE[op];
      const eq = op === SymOp.EQ || op === SymOp.NE || op === SymOp.SEQ || op === SymOp.SNE;
      if (cmp || eq) {
        const sa = this.#tr.term(a).sort;
        const sb = this.#tr.term(b).sort;
        const want = op === SymOp.NE || op === SymOp.SNE ? !taken : taken;
        if (sa === "Int" && sb === "Int") this.#compare(a, b, cmp ? (taken ? cmp : NEGATE[cmp]) : want ? "=" : "!=");
        else if (eq && sa === "String" && sb === "String") {
          const x = this.#string(a);
          const y = this.#string(b);
          if (want) this.#merge(x, y);
          else this.#unequal.push([x, y]);
        }
        return;
      }
      // a number used as a condition: nonzero
      if (this.#tr.term(node).sort === "Int") {
        const x = this.#side(node);
        if (x) this.#relate(x, { at: ZERO, off: 0 }, taken ? "!=" : "=");
      }
    } catch (e) {
      if (!(e instanceof Unsupported)) throw e;
    }
  }

  binding({ name, value }: Binding): void {
    const v = this.#tr.trace.vars.find((x) => x.name === name);
    if (!v || this.contradiction) return;
    if (typeof value === "number" && v.kind === SymKind.NUM) {
      if (Number.isSafeInteger(value)) this.#relate(this.#side(v.node)!, { at: ZERO, off: value }, "=");
    } else if (typeof value === "string" && v.kind === SymKind.STR) {
      const lit = `lit:${value}`;
      this.#literal.set(this.#find(lit), value);
      this.#merge(this.#string(v.node), lit);
    }
  }

  range({ name, lo, hi }: Range): void {
    const v = this.#tr.trace.vars.find((x) => x.name === name);
    if (!v || v.kind !== SymKind.NUM) return;
    const x = this.#side(v.node)!;
    if (lo !== undefined && Number.isSafeInteger(lo)) this.#relate(x, { at: ZERO, off: lo }, ">=");
    if (hi !== undefined && Number.isSafeInteger(hi)) this.#relate(x, { at: ZERO, off: hi }, "<=");
  }

  #assume(text: string, value: boolean): void {
    const old = this.#truth.get(text);
    if (old === undefined) this.#truth.set(text, value);
    else if (old !== value) this.contradiction = true;
  }

  // ---- strings ----

  /** the class key of string term `id` */
  #string(id: number): string {
    const n = this.#tr.trace.nodes[id];
    if (n && n[0] === SymOp.STR) {
      const value = this.#tr.trace.strs[toNumber(n[4] as SymNumber)]!;
      const key = `lit:${value}`;
      this.#literal.set(this.#find(key), value);
      return key;
    }
    return this.#tr.term(id).s;
  }

  #find(key: string): string {
    let r = key;
    for (let p = this.#parent.get(r); p !== undefined; p = this.#parent.get(r)) r = p;
    if (r !== key) this.#parent.set(key, r);
    return r;
  }

  #merge(x: string, y: string): void {
    const a = this.#find(x);
    const b = this.#find(y);
    if (a === b) return;
    const la = this.#literal.get(a);
    const lb = this.#literal.get(b);
    if (la !== undefined && lb !== undefined && la !== lb) this.contradiction = true;
    this.#parent.set(a, b);
    if (la !== undefined) this.#literal.set(b, la);
  }

  // ---- integers ----

  #compare(a: number, b: number, cmp: Cmp): void {
    const x = this.#side(a);
    const y = this.#side(b);
    if (x && y) this.#relate(x, y, cmp);
  }

  /** x cmp y, as bounds on the difference of their unknowns */
  #relate(x: Side, y: Side, cmp: Cmp): void {
    const k = y.off - x.off;
    if (!Number.isSafeInteger(k) || Math.abs(k) > MAX_CONST) return;
    if (x.at === y.at) {
      const holds =
        cmp === "<" ? 0 < k : cmp === "<=" ? 0 <= k : cmp === ">" ? 0 > k : cmp === ">=" ? 0 >= k : cmp === "=" ? k === 0 : k !== 0;
      if (!holds) this.contradiction = true;
      return;
    }
    if (cmp === "<") this.#atMost(x.at, y.at, k - 1);
    else if (cmp === "<=") this.#atMost(x.at, y.at, k);
    else if (cmp === ">") this.#atMost(y.at, x.at, -k - 1);
    else if (cmp === ">=") this.#atMost(y.at, x.at, -k);
    else if (cmp === "=") {
      this.#atMost(x.at, y.at, k);
      this.#atMost(y.at, x.at, -k);
    } else this.#distinct.push([x.at, y.at, k]);
  }

  /** x - y <= w */
  #atMost(x: number, y: number, w: number): void {
    this.#edges[y]!.push([x, w]);
  }

  #unknown(key: string): { at: number; fresh: boolean } {
    let at = this.#ids.get(key);
    if (at !== undefined) return { at, fresh: false };
    at = this.#edges.push([]) - 1;
    this.#ids.set(key, at);
    return { at, fresh: true };
  }

  /** integer term `id` as an unknown plus a constant (iterative along sums) */
  #side(id: number): Side | undefined {
    const nodes = this.#tr.trace.nodes;
    let off = 0;
    for (;;) {
      const n = nodes[id];
      if (!n) return undefined;
      const [op, , a, b] = n;
      if (op === SymOp.NUM) {
        const v = off + toNumber(n[4]);
        return Number.isSafeInteger(v) ? { at: ZERO, off: v } : undefined;
      }
      if (op === SymOp.TONUM || op === SymOp.FLOOR || op === SymOp.CEIL || op === SymOp.TRUNC) {
        if (this.#tr.term(a).sort !== "Int") break;
        id = a;
        continue;
      }
      if (op === SymOp.ADD || op === SymOp.SUB) {
        const right = this.#constant(b);
        const left = right === undefined && op === SymOp.ADD ? this.#constant(a) : undefined;
        if (right !== undefined) {
          off += op === SymOp.ADD ? right : -right;
          id = a;
        } else if (left !== undefined) {
          off += left;
          id = b;
        } else break;
        if (!Number.isSafeInteger(off)) return undefined;
        continue;
      }
      if (op === SymOp.STRLEN) {
        const len = this.#length(a);
        return { at: len.at, off: off + len.off };
      }
      break;
    }
    const term = this.#tr.term(id);
    if (term.sort !== "Int") return undefined;
    const { at, fresh } = this.#unknown(term.s);
    if (fresh) this.#bounds(id, at);
    return { at, off };
  }

  #constant(id: number): number | undefined {
    const n = this.#tr.trace.nodes[id];
    if (!n || n[0] !== SymOp.NUM) return undefined;
    const v = toNumber(n[4]);
    return Number.isSafeInteger(v) ? v : undefined;
  }

  /** the length of string term `id`: literal parts of a concatenation add up */
  #length(id: number): Side {
    let off = 0;
    for (;;) {
      const n = this.#tr.trace.nodes[id];
      if (n && n[0] === SymOp.STR) return { at: ZERO, off: off + this.#tr.trace.strs[toNumber(n[4] as SymNumber)]!.length };
      if (n && n[0] === SymOp.ADD && n[1] === SymKind.STR) {
        const [, , a, b] = n;
        const lit = (x: number) => {
          const m = this.#tr.trace.nodes[x];
          return m && m[0] === SymOp.STR ? this.#tr.trace.strs[toNumber(m[4] as SymNumber)]!.length : undefined;
        };
        const right = lit(b);
        const left = right === undefined ? lit(a) : undefined;
        const rest = right !== undefined ? a : left !== undefined ? b : undefined;
        if (rest !== undefined && this.#tr.term(rest).sort === "String") {
          off += (right ?? left)!;
          id = rest;
          continue;
        }
      }
      break;
    }
    const key = this.#tr.term(id).s;
    const { at, fresh } = this.#unknown(`(str.len ${key})`);
    if (fresh) {
      this.#lengths.set(key, at);
      this.#atMost(ZERO, at, 0); // len >= 0
    }
    return { at, off };
  }

  /** what the operation says about its result */
  #bounds(id: number, at: number): void {
    const [op, , a, b] = this.#tr.trace.nodes[id] as SymNode;
    const atLeast = (v: number) => this.#atMost(ZERO, at, -v);
    if (op === SymOp.CHARCODE) {
      atLeast(-1);
      this.#atMost(at, ZERO, MAX_CODE);
    } else if (op === SymOp.STRTOINT || op === SymOp.PARSEINT) atLeast(-1);
    else if (op === SymOp.ABS) atLeast(0);
    else if (op === SymOp.INDEXOF) {
      atLeast(-1);
      const pair = this.#tr.trace.nodes[b];
      const needle = pair && this.#tr.trace.nodes[pair[2]];
      if (needle && needle[0] === SymOp.STR && this.#tr.trace.strs[toNumber(needle[4] as SymNumber)]) {
        // a nonempty needle starts inside the string
        const len = this.#length(a);
        this.#atMost(at, len.at, len.off - 1);
      }
    }
  }

  // ---- bounds ----

  /**
   * The tightest range the differences give each numeric variable and each
   * string variable's length. Only meaningful once check() found nothing.
   */
  bounds(): Map<string, Bounds> {
    const out = new Map<string, Bounds>();
    if (this.#edges.length > MAX_UNKNOWNS) return out;
    const up = distances(this.#edges, ZERO);
    const reverse: [number, number][][] = this.#edges.map(() => []);
    this.#edges.forEach((es, y) => es.forEach(([x, w]) => reverse[x]!.push([y, w])));
    const down = distances(reverse, ZERO);
    if (!up || !down) return out;
    for (const v of this.#tr.trace.vars) {
      if (v.kind !== SymKind.NUM && v.kind !== SymKind.STR) continue;
      const key = smtVarName(v.name);
      const at = v.kind === SymKind.NUM ? this.#ids.get(key) : this.#lengths.get(key);
      if (at === undefined) continue;
      const hi = up[at]!;
      const lo = -down[at]!;
      if (Number.isFinite(hi) || Number.isFinite(lo)) out.set(v.name, { lo, hi });
    }
    return out;
  }

  // ---- deciding ----

  check(): boolean {
    if (this.contradiction) return true;
    for (const [x, y] of this.#unequal) if (this.#find(x) === this.#find(y)) return true;
    // a string equal to a literal has its length
    for (const [key, at] of this.#lengths) {
      const lit = this.#literal.get(this.#find(key));
      if (lit === undefined) continue;
      this.#atMost(at, ZERO, lit.length);
      this.#atMost(ZERO, at, -lit.length);
    }
    if (this.#edges.length > MAX_UNKNOWNS) return false;
    // a negative cycle: no integers satisfy the differences
    if (!distances(this.#edges)) return true;
    // a disequality the differences force to be an equality
    const from = new Map<number, number[]>();
    /** whether target - source <= w follows */
    const implied = (source: number, target: number, w: number) => {
      let d = from.get(source);
      if (!d) {
        if (from.size >= MAX_SOURCES) return false;
        from.set(source, (d = distances(this.#edges, source)!));
      }
      return d[target]! <= w;
    };
    for (const [x, y, k] of this.#distinct) {
      // x - y <= k and y - x <= -k; the search from the constants (shared by
      // most disequalities) goes first
      const upper = () => implied(y, x, k);
      const lower = () => implied(x, y, -k);
      const [first, second] = x === ZERO ? [lower, upper] : [upper, lower];
      if (first() && second()) return true;
    }
    return false;
  }
}

/**
 * Shortest distances over the difference edges, from `source` or from all
 * nodes at once; undefined if there is a negative cycle.
 */
function distances(edges: readonly [number, number][][], source?: number): number[] | undefined {
  const n = edges.length;
  const dist = new Array<number>(n).fill(source === undefined ? 0 : Infinity);
  const hops = new Array<number>(n).fill(0);
  const queued = new Array<boolean>(n).fill(source === undefined);
  const queue: number[] = source === undefined ? [...dist.keys()] : [source];
  if (source !== undefined) {
    dist[source] = 0;
    queued[source] = true;
  }
  for (let head = 0; head < queue.length; head++) {
    const y = queue[head]!;
    queued[y] = false;
    for (const [x, w] of edges[y]!) {
      const d = dist[y]! + w;
      if (d >= dist[x]!) continue;
      dist[x] = d;
      hops[x] = hops[y]! + 1;
      if (hops[x]! >= n) return undefined;
      if (!queued[x]) {
        queued[x] = true;
        queue.push(x);
      }
    }
  }
  return dist;
}

/** what relating the conditions' terms shows */
export interface Relations {
  /** the conditions contradict each other: they are unsatisfiable */
  contradiction: boolean;
  /**
   * Ranges of numeric variables and string lengths (by variable name) that
   * the conditions imply.
   */
  bounds: () => Map<string, Bounds>;
}

/** relates the conditions (with the bindings and ranges); integer queries only */
export function relate(
  tr: SmtTranslator,
  conditions: readonly Condition[],
  bindings: readonly Binding[] = [],
  ranges: readonly Range[] = [],
): Relations {
  if (tr.numberSort !== "Int") return { contradiction: false, bounds: () => new Map() };
  const facts = new Facts(tr);
  for (const c of conditions) facts.condition(c);
  for (const b of bindings) facts.binding(b);
  for (const r of ranges) facts.range(r);
  return { contradiction: facts.check(), bounds: () => facts.bounds() };
}

/**
 * True if the conditions (with the bindings and ranges) contradict each other
 * in the relations between their terms: they are unsatisfiable. Integer
 * queries only.
 */
export function contradicts(
  tr: SmtTranslator,
  conditions: readonly Condition[],
  bindings: readonly Binding[] = [],
  ranges: readonly Range[] = [],
): boolean {
  return relate(tr, conditions, bindings, ranges).contradiction;
}
