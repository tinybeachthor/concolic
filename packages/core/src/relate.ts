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
//
// Some facts hold only under a condition (a position indexOf found is not
// before where the search started). Once the plain ones are in, these rules
// run until nothing new follows:
//   - a difference that is at most k, and not k, is below k
//   - a found position lies between the start of its search and the end of
//     the string
//   - a slice is no longer than its string, and a nonempty one starts before
//     it ends
//   - a character known to be at a position bounds the searches for it, and
//     two characters never share a position
//   - the parts of a concatenation lie one after another: a character is not
//     inside a part that cannot hold it (a literal, a regex-checked string),
//     and a slice that falls on known text is that text
import { ALL_CHARS, has, intersect, subtract, type Ranges } from "./charset.ts";
import { regexShape } from "./regex.ts";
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
/** rounds of conditional facts per query, and the searches they may spend */
const MAX_ROUNDS = 24;
const MAX_ROUND_SOURCES = 512;
/** characters at known positions related to each other, per query */
const MAX_OCCURRENCES = 256;
/** longer concatenations are not taken apart */
const MAX_PARTS = 64;

const ZERO = 0;

type Cmp = "<" | "<=" | ">" | ">=" | "=" | "!=";
const NEGATE: Record<Cmp, Cmp> = { "<": ">=", "<=": ">", ">": "<=", ">=": "<", "=": "!=", "!=": "=" };
const COMPARE: Record<number, Cmp> = { [SymOp.LT]: "<", [SymOp.LE]: "<=", [SymOp.GT]: ">", [SymOp.GE]: ">=" };

/** a numeric term as unknown value `at` (ZERO: none) plus a constant */
type Side = { at: number; off: number };

const NOTHING: Side = { at: ZERO, off: 0 };
const shifted = (x: Side, by: number): Side => ({ at: x.at, off: x.off + by });

/** indexOf or lastIndexOf in string term `str`, with result `result` */
interface Search {
  last: boolean;
  str: string;
  needle: string | undefined;
  from: Side | undefined;
  result: Side;
  length: Side;
}

/** the slice `key` of string term `source`, from `from` to `to` */
interface Slice {
  key: string;
  source: string;
  from: Side;
  to: Side;
  length: Side;
  sourceLength: Side;
}

/** the character `code` is at `pos` of string term `str` */
interface Occurrence {
  str: string;
  code: number;
  pos: Side;
  length: Side;
}

/** one part of a concatenation, between two positions of it */
interface Part {
  key: string;
  /** a literal's value */
  text: string | undefined;
  start: Side;
  end: Side;
}

/** what the differences say during one round of the conditional facts */
interface Round {
  /** the largest value of x - y they allow */
  gap(x: Side, y: Side): number;
  /** x - y <= k follows */
  implied(x: Side, y: Side, k: number): boolean;
  /** records x - y <= k */
  require(x: Side, y: Side, k: number): void;
}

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
  // what the conditional facts are about
  /** terms met whose facts are still to be recorded (see #register) */
  #pending: number[] = [];
  #searches: Search[] = [];
  #slices: Slice[] = [];
  /** characters the conditions place */
  #characters: Occurrence[] = [];
  #cased: { key: string; of: string; upper: boolean }[] = [];
  /** the parts of the strings searched, sliced or indexed */
  #parts = new Map<string, Part[]>();
  /** per string term, from regex tests: the characters it may hold, its least length */
  #contents = new Map<string, { chars: Ranges; min: number }>();
  /** positions holding different characters: [x, y, k] with x - y != k */
  #apart = new Map<string, [number, number, number]>();
  /** the tightest bound recorded per pair by #tighten */
  #tightest = new Map<string, number>();
  /** edges per unknown before the conditional facts added theirs */
  #unconditional: number[] | undefined;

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
      if (op === SymOp.RETEST && whole !== null) this.#regex(a, b, taken);
      const cmp = COMPARE[op];
      const eq = op === SymOp.EQ || op === SymOp.NE || op === SymOp.SEQ || op === SymOp.SNE;
      if (cmp || eq) {
        const sa = this.#tr.term(a).sort;
        const sb = this.#tr.term(b).sort;
        const want = op === SymOp.NE || op === SymOp.SNE ? !taken : taken;
        if (sa === "Int" && sb === "Int") {
          this.#compare(a, b, cmp ? (taken ? cmp : NEGATE[cmp]) : want ? "=" : "!=");
          if (eq && want) {
            this.#character(a, b);
            this.#character(b, a);
          }
        } else if (eq && sa === "String" && sb === "String") {
          // their lengths take part in what is known about slices
          this.#length(a);
          this.#length(b);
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

  /** puts two string terms in one class; false if they already were */
  #merge(x: string, y: string): boolean {
    const a = this.#find(x);
    const b = this.#find(y);
    if (a === b) return false;
    const la = this.#literal.get(a);
    const lb = this.#literal.get(b);
    if (la !== undefined && lb !== undefined && la !== lb) this.contradiction = true;
    this.#parent.set(a, b);
    if (la !== undefined) this.#literal.set(b, la);
    return true;
  }

  #equals(key: string, value: string): boolean {
    const lit = `lit:${value}`;
    this.#literal.set(this.#find(lit), value);
    return this.#merge(key, lit);
  }

  /** the value of a literal string node */
  #text(id: number): string | undefined {
    const n = this.#tr.trace.nodes[id];
    return n && n[0] === SymOp.STR ? this.#tr.trace.strs[toNumber(n[4] as SymNumber)] : undefined;
  }

  // ---- what strings hold ----

  /** what a regex matching, or failing, says about the characters of a string */
  #regex(a: number, b: number, taken: boolean): void {
    const pair = this.#tr.trace.nodes[b];
    if (!pair) return;
    const source = this.#text(pair[2]);
    const flags = this.#constant(pair[3]);
    if (source === undefined || flags === undefined) return;
    const shape = regexShape(source, flags);
    if (!shape) return;
    let chars = ALL_CHARS;
    let min = 0;
    let max = Infinity;
    if (shape.kind === "anchored") {
      if (!taken) return;
      ({ chars, min, max } = shape);
    } else if (taken) min = 1;
    else if (shape.exact) chars = subtract(ALL_CHARS, shape.chars);
    else return;
    const key = this.#tr.term(a).s;
    const old = this.#contents.get(key);
    this.#contents.set(key, { chars: old ? intersect(old.chars, chars) : chars, min: Math.max(min, old?.min ?? 0) });
    if (min > 0) this.#relate(this.#length(a), { at: ZERO, off: min }, ">=");
    if (max <= MAX_CONST) this.#relate(this.#length(a), { at: ZERO, off: max }, "<=");
  }

  /** `x === k` where x is a character code: that character is at that position */
  #character(x: number, k: number): void {
    const n = this.#tr.trace.nodes[x];
    const code = this.#constant(k);
    if (!n || n[0] !== SymOp.CHARCODE || code === undefined || code < 0 || code > MAX_CODE) return;
    const pos = this.#side(n[3]);
    if (!pos) return;
    this.#takeApart(n[2]);
    this.#characters.push({ str: this.#tr.term(n[2]).s, code, pos, length: this.#length(n[2]) });
  }

  /** the parts of string term `id`, with the positions between them */
  #takeApart(id: number): void {
    const key = this.#tr.term(id).s;
    if (this.#parts.has(key)) return;
    const ids: number[] = [];
    const stack = [id];
    while (stack.length && ids.length <= MAX_PARTS) {
      const x = stack.pop()!;
      const n = this.#tr.trace.nodes[x];
      const joined =
        n && n[0] === SymOp.ADD && n[1] === SymKind.STR && this.#tr.term(n[2]).sort === "String" && this.#tr.term(n[3]).sort === "String";
      if (joined) stack.push(n[3], n[2]);
      else ids.push(x);
    }
    if (ids.length > MAX_PARTS) return;
    const parts: Part[] = [];
    let start = NOTHING;
    // the position after some parts is the same in every string starting with them
    let prefix = "cat";
    for (const p of ids) {
      const part = this.#tr.term(p).s;
      const text = this.#text(p);
      prefix += `\u0000${part}`;
      let end: Side;
      if (text !== undefined) end = shifted(start, text.length);
      else if (!parts.length) end = this.#length(p);
      else {
        const { at, fresh } = this.#unknown(prefix);
        end = { at, off: 0 };
        if (fresh) this.#relate(start, end, "<=");
      }
      parts.push({ key: part, text, start, end });
      start = end;
    }
    this.#parts.set(key, parts);
    if (ids.length > 1) this.#relate(this.#length(id), start, "=");
  }

  /**
   * Records what the conditional facts need about the terms met. Done from a
   * list, not on the way: terms nest as deeply as loops run.
   */
  #register(): void {
    // recording one term can bring in further terms
    for (let k = 0; k < this.#pending.length; k++) {
      const id = this.#pending[k]!;
      const [op, , a, b] = this.#tr.trace.nodes[id] as SymNode;
      const pair = this.#tr.trace.nodes[b];
      if (op === SymOp.INDEXOF || op === SymOp.LASTINDEXOF) {
        if (!pair) continue;
        this.#takeApart(a);
        this.#searches.push({
          last: op === SymOp.LASTINDEXOF,
          str: this.#tr.term(a).s,
          needle: this.#text(pair[2]),
          from: this.#side(pair[3]),
          result: this.#side(id)!,
          length: this.#length(a),
        });
      } else if (op === SymOp.SLICE) {
        const from = pair && this.#side(pair[2]);
        const to = pair && this.#side(pair[3]);
        if (!from || !to) continue;
        this.#takeApart(a);
        this.#slices.push({
          key: this.#tr.term(id).s,
          source: this.#tr.term(a).s,
          from,
          to,
          length: this.#length(id),
          sourceLength: this.#length(a),
        });
      } else {
        // case mapping keeps the length
        this.#relate(this.#length(id), this.#length(a), "=");
        this.#cased.push({ key: this.#tr.term(id).s, of: this.#tr.term(a).s, upper: op === SymOp.UPPER });
      }
    }
    this.#pending = [];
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

  /** #atMost, unless that bound or a tighter one is recorded; true if added */
  #tighten(x: number, y: number, w: number): boolean {
    const key = `${x} ${y}`;
    if (Math.abs(w) > MAX_CONST || (this.#tightest.get(key) ?? Infinity) <= w) return false;
    this.#tightest.set(key, w);
    this.#atMost(x, y, w);
    return true;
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
      const op = (this.#tr.trace.nodes[id] || undefined)?.[0];
      if (op === SymOp.SLICE || op === SymOp.LOWER || op === SymOp.UPPER) this.#pending.push(id);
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
    else if (op === SymOp.LASTINDEXOF) {
      atLeast(-1);
      this.#pending.push(id);
    } else if (op === SymOp.INDEXOF) {
      atLeast(-1);
      this.#pending.push(id);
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
   * What only the conditional facts show is left out: these ranges steer
   * which inputs get picked, and the tighter ones lost branch coverage on the
   * benchmarks (loadPort, parseSetCookie).
   */
  bounds(): Map<string, Bounds> {
    const out = new Map<string, Bounds>();
    if (this.#edges.length > MAX_UNKNOWNS) return out;
    const edges = this.#unconditional ? this.#edges.map((es, y) => es.slice(0, this.#unconditional![y])) : this.#edges;
    const up = distances(edges, ZERO);
    const reverse: [number, number][][] = edges.map(() => []);
    edges.forEach((es, y) => es.forEach(([x, w]) => reverse[x]!.push([y, w])));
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

  // ---- conditional facts ----

  /** applies them until nothing new follows; true on a contradiction */
  #saturate(): boolean {
    let sources = MAX_ROUND_SOURCES;
    for (let n = 0; n < MAX_ROUNDS; n++) {
      if (!distances(this.#edges)) return true;
      // distances as the round found them: what it adds shows in the next
      const from = new Map<number, number[]>();
      let changed = false;
      const round: Round = {
        gap: (x, y) => {
          if (x.at === y.at) return x.off - y.off;
          let d = from.get(y.at);
          if (!d) {
            if (!sources) return Infinity;
            sources--;
            // undefined: a cycle this round closed, which the next one sees
            from.set(y.at, (d = distances(this.#edges, y.at) ?? []));
          }
          return (d[x.at] ?? Infinity) + x.off - y.off;
        },
        implied: (x, y, k) => round.gap(x, y) <= k,
        require: (x, y, k) => {
          if (round.implied(x, y, k)) return;
          if (x.at === y.at) this.contradiction = true;
          else if (this.#tighten(x.at, y.at, k - x.off + y.off)) changed = true;
        },
      };
      this.#excluded(round);
      this.#found(round);
      const sliced = this.#sliced(round);
      const placed = this.#placed(round);
      if (this.#stringsContradict()) return true;
      if (!changed && !sliced && !placed) return false;
    }
    return false;
  }

  /** x - y <= k and x - y != k give x - y <= k - 1 */
  #excluded(r: Round): void {
    for (const list of [this.#distinct, this.#apart.values()]) {
      for (const [x, y, k] of list) {
        const a = { at: x, off: 0 };
        const b = { at: y, off: 0 };
        if (r.implied(a, b, k)) r.require(a, b, k - 1);
        if (r.implied(b, a, -k)) r.require(b, a, -k - 1);
      }
    }
  }

  /** where a position that was found can be */
  #found(r: Round): void {
    for (const s of this.#searches) {
      if (!r.implied(NOTHING, s.result, 0)) continue;
      // a negative start counts as 0: indexOf finds at max(from, 0) or after,
      // lastIndexOf at max(from, 0) or before
      if (s.from && !s.last) r.require(s.from, s.result, 0);
      if (s.from && s.last) {
        if (r.implied(s.from, NOTHING, 0)) r.require(s.result, NOTHING, 0);
        // max(from, 0) is at most `below` past from, if from is at least -below
        const below = Math.max(0, r.gap(NOTHING, s.from));
        if (Number.isFinite(below)) r.require(s.result, s.from, below);
      }
      if (s.needle !== undefined) r.require(s.result, s.length, -s.needle.length);
    }
  }

  /** lengths and, on known text, values of slices; true if strings were related */
  #sliced(r: Round): boolean {
    let related = false;
    for (const c of this.#slices) {
      // negative ends count from the end of the string: not handled
      if (!r.implied(NOTHING, c.from, 0) || !r.implied(NOTHING, c.to, 0)) continue;
      r.require(c.length, c.sourceLength, 0);
      const least = -r.gap(NOTHING, c.length);
      if (least >= 1 && Number.isFinite(least)) {
        r.require(c.from, c.to, -least);
        r.require(c.from, c.sourceLength, -least);
      }
      if (r.implied(c.to, c.from, 0) || r.implied(c.sourceLength, c.from, 0)) r.require(c.length, NOTHING, 0);
      for (const part of this.#parts.get(c.source) ?? []) {
        /** how far into the part x is, if that is determined */
        const into = (x: Side) => {
          const k = r.gap(x, part.start);
          return Number.isFinite(k) && r.gap(part.start, x) === -k ? k : undefined;
        };
        const i = into(c.from);
        if (i === undefined) continue;
        if (part.text === undefined) {
          if (i === 0 && r.implied(c.to, part.end, 0) && r.implied(part.end, c.to, 0)) related = this.#merge(c.key, part.key) || related;
          continue;
        }
        const j = into(c.to);
        if (i >= 0 && j !== undefined && i <= j && j <= part.text.length) related = this.#equals(c.key, part.text.slice(i, j)) || related;
      }
    }
    for (const c of this.#cased) {
      const value = this.#literal.get(this.#find(c.of));
      if (value === undefined) continue;
      // ASCII case mapping, as the translation has it
      const mapped = value.replace(c.upper ? /[a-z]/g : /[A-Z]/g, (ch) => (c.upper ? ch.toUpperCase() : ch.toLowerCase()));
      related = this.#equals(c.key, mapped) || related;
    }
    return related;
  }

  /** characters, their positions and searches for them; true if positions were set apart */
  #placed(r: Round): boolean {
    const found = this.#searches.flatMap((s): Occurrence[] =>
      s.needle?.length === 1 && r.implied(NOTHING, s.result, 0)
        ? [{ str: s.str, code: s.needle.charCodeAt(0), pos: s.result, length: s.length }]
        : [],
    );
    const known = [...this.#characters, ...found].slice(0, MAX_OCCURRENCES);
    let separated = false;
    known.forEach((o, i) => {
      r.require(NOTHING, o.pos, 0);
      r.require(o.pos, o.length, -1);
      for (const part of this.#parts.get(o.str) ?? []) this.#within(r, o, part);
      for (const other of known.slice(0, i)) {
        if (other.str !== o.str || other.code === o.code) continue;
        const [p, q] = [o.pos, other.pos];
        if (p.at === q.at) {
          if (p.off === q.off) this.contradiction = true;
          continue;
        }
        const key = `${p.at} ${p.off} ${q.at} ${q.off}`;
        if (this.#apart.has(key)) continue;
        this.#apart.set(key, [p.at, q.at, q.off - p.off]);
        separated = true;
      }
    });
    // parts known to be nonempty
    for (const parts of this.#parts.values()) {
      for (const part of parts) {
        const min = part.text === undefined ? this.#contents.get(part.key)?.min : undefined;
        if (min) r.require(part.start, part.end, -min);
      }
    }
    for (const s of this.#searches) {
      const { from, needle } = s;
      if (needle?.length !== 1 || !from) continue;
      const code = needle.charCodeAt(0);
      const positions = known.filter((o) => o.str === s.str && o.code === code).map((o) => o.pos);
      for (const part of this.#parts.get(s.str) ?? []) {
        for (let k = part.text?.indexOf(needle) ?? -1; k >= 0; k = part.text!.indexOf(needle, k + 1)) positions.push(shifted(part.start, k));
      }
      const missing = r.implied(s.result, NOTHING, -1);
      for (const p of positions) {
        // indexOf stops at the first at or after its start, lastIndexOf at the
        // last at or before it; finding nothing, none is on that side
        if (s.last ? r.implied(p, from, 0) : r.implied(from, p, 0)) {
          r.require(NOTHING, s.result, 0);
          if (s.last) r.require(p, s.result, 0);
          else r.require(s.result, p, 0);
        }
        if (missing) {
          if (s.last) r.require(from, p, -1);
          else r.require(p, from, -1);
        }
      }
    }
    return separated;
  }

  /** keeps a character out of the positions of a part that cannot be it */
  #within(r: Round, { code, pos }: Occurrence, { key, text, start, end }: Part): void {
    if (text === undefined) {
      const chars = this.#contents.get(key)?.chars;
      if (!chars || has(chars, code)) return;
      if (r.implied(start, pos, 0)) r.require(end, pos, 0);
      if (r.implied(pos, end, -1)) r.require(pos, start, -1);
      return;
    }
    // from the first and from the last position it may have, skip the others
    let lo = -r.gap(start, pos);
    if (lo >= 0 && lo < text.length) {
      while (lo < text.length && text.charCodeAt(lo) !== code) lo++;
      r.require(shifted(start, lo), pos, 0);
    }
    let hi = r.gap(pos, start);
    if (hi >= 0 && hi < text.length) {
      while (hi >= 0 && text.charCodeAt(hi) !== code) hi--;
      r.require(pos, shifted(start, hi), 0);
    }
  }

  // ---- deciding ----

  /** a contradiction among the strings, whose literals' lengths are recorded */
  #stringsContradict(): boolean {
    if (this.contradiction) return true;
    for (const [x, y] of this.#unequal) if (this.#find(x) === this.#find(y)) return true;
    // a string equal to a literal has its length
    for (const [key, at] of this.#lengths) {
      const lit = this.#literal.get(this.#find(key));
      if (lit === undefined) continue;
      this.#tighten(at, ZERO, lit.length);
      this.#tighten(ZERO, at, -lit.length);
    }
    return false;
  }

  check(): boolean {
    if (this.contradiction) return true;
    this.#register();
    if (this.#stringsContradict()) return true;
    if (this.#edges.length > MAX_UNKNOWNS) return false;
    this.#unconditional = this.#edges.map((es) => es.length);
    if (this.#saturate()) return true;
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
