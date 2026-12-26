// JS regular expressions as SMT-LIB regexes, for modeling RegExp.prototype.test.
//
// Characters are UTF-16 code units (as everywhere in the solver encoding), so
// sets are interval lists over [0, 0xFFFF]. Supported: literals and escapes,
// classes (incl. negated, \d \w \s and their complements), `.`, groups,
// alternation, greedy/lazy quantifiers, `^`/`$` at the ends of top-level
// alternatives, and the i/s/u/d flags (case folding is ASCII only). Anything
// else (backreferences, lookaround, \b, \p{..}, anchors with the m flag, the
// v flag) throws RegexUnsupported.

export const LRE_FLAG = {
  GLOBAL: 1, IGNORECASE: 2, MULTILINE: 4, DOTALL: 8, UNICODE: 16, STICKY: 32,
  INDICES: 64, NAMED_GROUPS: 128, UNICODE_SETS: 256,
} as const;

const FLAG_CHARS: [number, string][] = [
  [LRE_FLAG.INDICES, "d"], [LRE_FLAG.GLOBAL, "g"], [LRE_FLAG.IGNORECASE, "i"], [LRE_FLAG.MULTILINE, "m"],
  [LRE_FLAG.DOTALL, "s"], [LRE_FLAG.UNICODE, "u"], [LRE_FLAG.UNICODE_SETS, "v"], [LRE_FLAG.STICKY, "y"],
];

/** the flags string (e.g. "gi") for libregexp flag bits */
export function regexFlagString(bits: number): string {
  return FLAG_CHARS.filter(([b]) => bits & b).map(([, c]) => c).join("");
}

export class RegexUnsupported extends Error {}

const MAX_CH = 0xffff;
type Ranges = [number, number][];

type RNode =
  | { t: "set"; r: Ranges; neg?: boolean }
  | { t: "cat"; items: RNode[] }
  | { t: "alt"; alts: RNode[] }
  | { t: "rep"; node: RNode; min: number; max: number }
  | { t: "bol" }
  | { t: "eol" };

// ---- character sets ---------------------------------------------------------

function norm(r: Ranges): Ranges {
  const s = r.filter(([a, b]) => a <= b).sort((x, y) => x[0] - y[0]);
  const out: Ranges = [];
  for (const [a, b] of s) {
    const last = out[out.length - 1];
    if (last && a <= last[1] + 1) last[1] = Math.max(last[1], b);
    else out.push([a, b]);
  }
  return out;
}

function complement(r: Ranges): Ranges {
  const out: Ranges = [];
  let next = 0;
  for (const [a, b] of norm(r)) {
    if (a > next) out.push([next, a - 1]);
    next = b + 1;
  }
  if (next <= MAX_CH) out.push([next, MAX_CH]);
  return out;
}

/** adds the other ASCII case of every letter in r */
function foldCase(r: Ranges): Ranges {
  const extra: Ranges = [];
  for (const [a, b] of r) {
    const up = [Math.max(a, 65), Math.min(b, 90)];
    if (up[0]! <= up[1]!) extra.push([up[0]! + 32, up[1]! + 32]);
    const lo = [Math.max(a, 97), Math.min(b, 122)];
    if (lo[0]! <= lo[1]!) extra.push([lo[0]! - 32, lo[1]! - 32]);
  }
  return norm([...r, ...extra]);
}

const DIGIT: Ranges = [[48, 57]];
const WORD: Ranges = [[48, 57], [65, 90], [95, 95], [97, 122]];
const SPACE: Ranges = norm([
  [9, 13], [32, 32], [0xa0, 0xa0], [0x1680, 0x1680], [0x2000, 0x200a], [0x2028, 0x2029],
  [0x202f, 0x202f], [0x205f, 0x205f], [0x3000, 0x3000], [0xfeff, 0xfeff],
]);
const LINE_TERMINATORS: Ranges = [[10, 10], [13, 13], [0x2028, 0x2029]];

// ---- parser -------------------------------------------------------------------

class Parser {
  i = 0;
  readonly src: string;
  readonly flags: number;
  constructor(src: string, flags: number) {
    this.src = src;
    this.flags = flags;
  }

  get unicode(): boolean {
    return (this.flags & LRE_FLAG.UNICODE) !== 0;
  }

  fail(what: string): never {
    throw new RegexUnsupported(`${what} in /${this.src}/`);
  }

  peek(k = 0): string | undefined {
    return this.src[this.i + k];
  }

  parse(): RNode {
    const n = this.alt();
    if (this.i < this.src.length) this.fail(`unexpected "${this.peek()}"`);
    return n;
  }

  alt(): RNode {
    const alts = [this.seq()];
    while (this.peek() === "|") {
      this.i++;
      alts.push(this.seq());
    }
    return alts.length === 1 ? alts[0]! : { t: "alt", alts };
  }

  seq(): RNode {
    const items: RNode[] = [];
    for (;;) {
      const c = this.peek();
      if (c === undefined || c === "|" || c === ")") break;
      const atom = this.atom();
      items.push(this.quantified(atom));
    }
    return { t: "cat", items };
  }

  quantified(atom: RNode): RNode {
    let min: number;
    let max: number;
    const c = this.peek();
    if (c === "*") [min, max] = [0, Infinity];
    else if (c === "+") [min, max] = [1, Infinity];
    else if (c === "?") [min, max] = [0, 1];
    else if (c === "{") {
      const m = /^\{(\d+)(,(\d*))?\}/.exec(this.src.slice(this.i));
      if (!m) {
        if (this.unicode) this.fail("malformed quantifier");
        return atom; // not a quantifier: "{" is a literal, parsed as the next atom
      }
      min = Number(m[1]);
      max = m[2] === undefined ? min : m[3] === "" ? Infinity : Number(m[3]);
      this.i += m[0].length - 1;
    } else return atom;
    this.i++;
    if (this.peek() === "?") this.i++; // lazy: same language
    if (atom.t === "bol" || atom.t === "eol") this.fail("quantified anchor");
    return this.quantified({ t: "rep", node: atom, min, max });
  }

  atom(): RNode {
    const c = this.src[this.i++]!;
    switch (c) {
      case "^":
        return { t: "bol" };
      case "$":
        return { t: "eol" };
      case ".":
        return { t: "set", r: this.flags & LRE_FLAG.DOTALL ? [[0, MAX_CH]] : complement(LINE_TERMINATORS) };
      case "(": {
        if (this.peek() === "?") {
          const k = this.peek(1);
          if (k === ":") this.i += 2;
          else if (k === "<" && this.peek(2) !== "=" && this.peek(2) !== "!") {
            const end = this.src.indexOf(">", this.i);
            if (end < 0) this.fail("malformed group name");
            this.i = end + 1;
          } else this.fail("lookaround");
        }
        const inner = this.alt();
        if (this.peek() !== ")") this.fail("unterminated group");
        this.i++;
        return inner;
      }
      case "[":
        return this.cls();
      case "\\":
        return this.escape();
      case "*":
      case "+":
      case "?":
        return this.fail("nothing to repeat");
      case "{":
        if (this.unicode || /^\d+(,\d*)?\}/.test(this.src.slice(this.i))) this.fail("nothing to repeat");
        return this.char(c.charCodeAt(0));
      default:
        return this.char(c.charCodeAt(0));
    }
  }

  char(code: number): RNode {
    return { t: "set", r: [[code, code]] };
  }

  /** escape after "\" outside a class */
  escape(): RNode {
    const c = this.peek();
    if (c === undefined) this.fail("trailing backslash");
    if (c === "b" || c === "B") this.fail("word boundary");
    if (/[1-9]/.test(c)) this.fail("backreference");
    if (c === "k" && (this.unicode || this.flags & LRE_FLAG.NAMED_GROUPS)) this.fail("named backreference");
    const set = this.classEscape();
    if (set) return { t: "set", r: set };
    return this.char(this.charEscape(false));
  }

  /** \d \D \w \W \s \S, consuming it; or undefined */
  classEscape(): Ranges | undefined {
    const c = this.peek();
    const sets: Record<string, Ranges> = {
      d: DIGIT, D: complement(DIGIT), w: WORD, W: complement(WORD), s: SPACE, S: complement(SPACE),
    };
    if (c !== undefined && sets[c]) {
      this.i++;
      return sets[c];
    }
    if (c === "p" || c === "P") {
      if (this.unicode) this.fail("unicode property escape");
    }
    return undefined;
  }

  /** a single-character escape after "\" (consumes it) */
  charEscape(inClass: boolean): number {
    const c = this.src[this.i++]!;
    switch (c) {
      case "t": return 9;
      case "n": return 10;
      case "v": return 11;
      case "f": return 12;
      case "r": return 13;
      case "b": if (inClass) return 8; break;
      case "0":
        if (!/[0-9]/.test(this.peek() ?? "")) return 0;
        return this.fail("octal escape");
      case "c": {
        const l = this.peek();
        if (l && /[A-Za-z]/.test(l)) {
          this.i++;
          return l.charCodeAt(0) % 32;
        }
        if (this.unicode) this.fail("malformed \\c");
        this.i--; // "\c" is a literal backslash, then "c"
        return 92;
      }
      case "x": {
        const m = /^[0-9a-fA-F]{2}/.exec(this.src.slice(this.i));
        if (m) {
          this.i += 2;
          return parseInt(m[0], 16);
        }
        if (this.unicode) this.fail("malformed \\x");
        return 120;
      }
      case "u": {
        const m = /^[0-9a-fA-F]{4}/.exec(this.src.slice(this.i));
        if (m) {
          this.i += 4;
          return parseInt(m[0], 16);
        }
        if (this.unicode && this.peek() === "{") {
          const b = /^\{([0-9a-fA-F]+)\}/.exec(this.src.slice(this.i));
          if (!b) this.fail("malformed \\u{}");
          const cp = parseInt(b[1]!, 16);
          if (cp > MAX_CH) this.fail("astral code point");
          this.i += b[0].length;
          return cp;
        }
        if (this.unicode) this.fail("malformed \\u");
        return 117;
      }
    }
    if (this.unicode && /[A-Za-z0-9]/.test(c)) this.fail(`escape \\${c}`);
    return c.charCodeAt(0); // identity escape
  }

  cls(): RNode {
    if (this.flags & LRE_FLAG.UNICODE_SETS) this.fail("v-flag class");
    let neg = false;
    if (this.peek() === "^") {
      neg = true;
      this.i++;
    }
    const r: Ranges = [];
    // one class atom: a code unit, or a set (\d etc.)
    const classAtom = (): number | Ranges => {
      const c = this.src[this.i++];
      if (c === undefined) this.fail("unterminated class");
      if (c !== "\\") return c.charCodeAt(0);
      const set = this.classEscape();
      if (set) return set;
      return this.charEscape(true);
    };
    while (this.peek() !== "]") {
      if (this.peek() === undefined) this.fail("unterminated class");
      const a = classAtom();
      if (this.peek() === "-" && this.peek(1) !== "]" && this.peek(1) !== undefined) {
        this.i++;
        const b = classAtom();
        if (typeof a === "number" && typeof b === "number") {
          if (a > b) this.fail("range out of order");
          r.push([a, b]);
          continue;
        }
        if (this.unicode) this.fail("class escape in range");
        // "-" is literal next to a class escape
        for (const x of [a, 45, b]) typeof x === "number" ? r.push([x, x]) : r.push(...x);
        continue;
      }
      typeof a === "number" ? r.push([a, a]) : r.push(...a);
    }
    this.i++;
    // negation applies after case folding (see Emitter.ranges)
    return { t: "set", r: norm(r), neg };
  }
}

// ---- SMT emission --------------------------------------------------------------

function chLit(c: number): string {
  return `"\\u{${c.toString(16)}}"`;
}

function strToRe(codes: number[]): string {
  let out = '"';
  for (const c of codes) {
    if (c === 0x22) out += '""';
    else if (c >= 0x20 && c <= 0x7e && c !== 0x5c) out += String.fromCharCode(c);
    else out += `\\u{${c.toString(16)}}`;
  }
  return `(str.to_re ${out}")`;
}

function setToSmt(r: Ranges): string {
  if (!r.length) return "re.none";
  const parts = r.map(([a, b]) => (a === b ? strToRe([a]) : `(re.range ${chLit(a)} ${chLit(b)})`));
  return parts.length === 1 ? parts[0]! : `(re.union ${parts.join(" ")})`;
}

function union(parts: string[]): string {
  return parts.length === 1 ? parts[0]! : `(re.union ${parts.join(" ")})`;
}

class Emitter {
  readonly flags: number;
  constructor(flags: number) {
    this.flags = flags;
  }

  ranges(n: { t: "set"; r: Ranges; neg?: boolean }): Ranges {
    const r = this.flags & LRE_FLAG.IGNORECASE ? foldCase(n.r) : n.r;
    return n.neg ? complement(r) : r;
  }

  emit(n: RNode): string {
    switch (n.t) {
      case "set":
        return setToSmt(this.ranges(n));
      case "alt":
        return union(n.alts.map((a) => this.emit(a)));
      case "cat": {
        const parts: string[] = [];
        let lit: number[] = [];
        const flush = () => {
          if (lit.length) parts.push(strToRe(lit));
          lit = [];
        };
        for (const it of n.items) {
          if (it.t === "bol" || it.t === "eol") throw new RegexUnsupported("anchor inside the pattern");
          if (it.t === "set") {
            const r = this.ranges(it);
            if (r.length === 1 && r[0]![0] === r[0]![1]) {
              lit.push(r[0]![0]);
              continue;
            }
          }
          flush();
          parts.push(this.emit(it));
        }
        flush();
        if (!parts.length) return '(str.to_re "")';
        return parts.length === 1 ? parts[0]! : `(re.++ ${parts.join(" ")})`;
      }
      case "rep": {
        const x = this.emit(n.node);
        const { min, max } = n;
        if (max === Infinity) {
          if (min === 0) return `(re.* ${x})`;
          if (min === 1) return `(re.+ ${x})`;
          return `(re.++ ((_ re.loop ${min} ${min}) ${x}) (re.* ${x}))`;
        }
        if (min === 0 && max === 1) return `(re.opt ${x})`;
        if (max < min) throw new RegexUnsupported("numbers out of order in quantifier");
        return `((_ re.loop ${min} ${max}) ${x})`;
      }
      case "bol":
      case "eol":
        throw new RegexUnsupported("anchor inside the pattern");
    }
  }
}

// ---- samples -------------------------------------------------------------------

/** a printable member of the ranges if there is one, else the lowest */
function someMember(r: Ranges): string {
  for (const [lo, hi] of r) {
    const a = Math.max(lo, 0x30);
    if (a <= Math.min(hi, 0x7e)) return String.fromCharCode(a);
  }
  for (const [lo, hi] of r) {
    const a = Math.max(lo, 0x20);
    if (a <= Math.min(hi, 0x7e)) return String.fromCharCode(a);
  }
  return r.length ? String.fromCharCode(r[0]![0]) : "";
}

/**
 * A few strings the pattern matches (as a whole, ignoring anchors): one per
 * top-level alternative, built from the first printable member of each set
 * and the fewest repetitions. undefined if the pattern is outside the model.
 */
export function regexSamples(source: string, flags: number): string[] | undefined {
  let root: RNode;
  try {
    root = new Parser(source, flags).parse();
  } catch (e) {
    if (e instanceof RegexUnsupported) return undefined;
    throw e;
  }
  const em = new Emitter(flags);
  const one = (n: RNode): string => {
    switch (n.t) {
      case "set":
        return someMember(em.ranges(n));
      case "cat":
        return n.items.map(one).join("");
      case "alt":
        return n.alts.length ? one(n.alts[0]!) : "";
      case "rep":
        return one(n.node).repeat(Math.min(n.min, 64));
      default:
        return "";
    }
  };
  const alts = root.t === "alt" ? root.alts : [root];
  return [...new Set(alts.map(one))];
}

/** a character no set of the pattern holds, if there is one: it matches nothing */
export function regexOutsider(source: string, flags: number): string | undefined {
  let root: RNode;
  try {
    root = new Parser(source, flags).parse();
  } catch (e) {
    if (e instanceof RegexUnsupported) return undefined;
    throw e;
  }
  const em = new Emitter(flags);
  const all: Ranges = [];
  const walk = (n: RNode): void => {
    if (n.t === "set") all.push(...em.ranges(n));
    else if (n.t === "cat") n.items.forEach(walk);
    else if (n.t === "alt") n.alts.forEach(walk);
    else if (n.t === "rep") walk(n.node);
  };
  walk(root);
  const used = norm(all);
  for (let c = 0x21; c < 0x7f; c++) if (!used.some(([a, b]) => a <= c && c <= b)) return String.fromCharCode(c);
  return undefined;
}

// ---- shapes --------------------------------------------------------------------

/**
 * What a pattern says about the strings it matches, for abstract reasoning:
 *   anchored  a match means every character is in `chars` and the length is in
 *             [min, max]; with `exact`, that is also sufficient
 *   search    a match means some character is in `chars`; with `exact`, that
 *             is also sufficient
 * undefined: nothing is known.
 */
export interface RegexShape {
  kind: "anchored" | "search";
  chars: [number, number][];
  min: number;
  max: number;
  exact: boolean;
}

export function regexShape(source: string, flags: number): RegexShape | undefined {
  if (flags & (LRE_FLAG.GLOBAL | LRE_FLAG.STICKY | LRE_FLAG.MULTILINE)) return undefined;
  let root: RNode;
  try {
    root = new Parser(source, flags).parse();
  } catch (e) {
    if (e instanceof RegexUnsupported) return undefined;
    throw e;
  }
  const em = new Emitter(flags);
  /** characters and length range of a pattern without anchors */
  const measure = (n: RNode): { chars: Ranges; min: number; max: number } | undefined => {
    if (n.t === "set") return { chars: em.ranges(n), min: 1, max: 1 };
    if (n.t === "rep") {
      const x = measure(n.node);
      if (!x || n.max < n.min) return undefined;
      return { chars: x.chars, min: x.min * n.min, max: x.max === 0 || n.max === 0 ? 0 : x.max * n.max };
    }
    if (n.t !== "cat" && n.t !== "alt") return undefined;
    const parts = (n.t === "cat" ? n.items : n.alts).map(measure);
    if (parts.some((x) => !x)) return undefined;
    const xs = parts as { chars: Ranges; min: number; max: number }[];
    const chars = norm(xs.flatMap((x) => x.chars));
    return n.t === "cat"
      ? { chars, min: xs.reduce((a, x) => a + x.min, 0), max: xs.reduce((a, x) => a + x.max, 0) }
      : { chars, min: Math.min(...xs.map((x) => x.min)), max: Math.max(...xs.map((x) => x.max)) };
  };
  const alts = root.t === "alt" ? root.alts : [root];
  const shapes: RegexShape[] = [];
  for (const a of alts) {
    const items = a.t === "cat" ? [...a.items] : [a];
    let bol = false;
    let eol = false;
    while (items[0]?.t === "bol") {
      items.shift();
      bol = true;
    }
    while (items[items.length - 1]?.t === "eol") {
      items.pop();
      eol = true;
    }
    const one = items.length === 1 ? items[0]! : undefined;
    const single = one?.t === "set" || (one?.t === "rep" && one.node.t === "set");
    if (bol && eol) {
      const m = measure({ t: "cat", items });
      if (!m) return undefined;
      shapes.push({ kind: "anchored", ...m, exact: single });
    } else if (!bol && !eol && (one?.t === "set" || (one?.t === "rep" && one.node.t === "set" && one.min === 1))) {
      const set = (one.t === "set" ? one : one.node) as Extract<RNode, { t: "set" }>;
      shapes.push({ kind: "search", chars: em.ranges(set), min: 1, max: Infinity, exact: true });
    } else return undefined;
  }
  if (shapes.length === 1) return shapes[0];
  if (shapes.some((x) => x.kind !== shapes[0]!.kind)) return undefined;
  return {
    kind: shapes[0]!.kind,
    chars: norm(shapes.flatMap((x) => x.chars)),
    min: Math.min(...shapes.map((x) => x.min)),
    max: Math.max(...shapes.map((x) => x.max)),
    // a union of character searches is a search; of anchored classes it is not
    exact: shapes[0]!.kind === "search",
  };
}

/**
 * SMT Bool for `new RegExp(source, flags).test(subject)` (subject is an SMT
 * String term). Throws RegexUnsupported for features outside the model.
 */
export function regexTestTerm(subject: string, source: string, flags: number): string {
  if (flags & (LRE_FLAG.GLOBAL | LRE_FLAG.STICKY)) throw new RegexUnsupported("g/y flag (lastIndex state)");
  const root = new Parser(source, flags).parse();
  const em = new Emitter(flags);
  const any = "(re.* re.allchar)";
  const alts = root.t === "alt" ? root.alts : [root];
  const parts = alts.map((a) => {
    const items = a.t === "cat" ? [...a.items] : [a];
    let bol = false;
    let eol = false;
    while (items[0]?.t === "bol") {
      items.shift();
      bol = true;
    }
    while (items[items.length - 1]?.t === "eol") {
      items.pop();
      eol = true;
    }
    if ((bol || eol) && flags & LRE_FLAG.MULTILINE) throw new RegexUnsupported("anchor with the m flag");
    const body = em.emit({ t: "cat", items });
    const seq = [bol ? "" : any, body, eol ? "" : any].filter(Boolean);
    return seq.length === 1 ? seq[0]! : `(re.++ ${seq.join(" ")})`;
  });
  return `(str.in_re ${subject} ${union(parts)})`;
}

// ---- all strings of a shape ------------------------------------------------------

/** an NFA state: moves without a character, and moves on one of a set */
interface State {
  eps: number[];
  edges: [Ranges, number][];
}

/** repetitions written out, and the states they may make */
const MAX_COPIES = 64;
const MAX_STATES = 1000;
/** distinct sets of NFA states followed at one position */
const MAX_FAMILY = 64;

interface Nfa {
  states: State[];
  start: number;
  accept: number;
}

const nfas = new Map<string, Nfa | null>();

/** the pattern as an NFA of whole strings, if both its ends are anchored */
function wholeNfa(source: string, flags: number): Nfa | undefined {
  if (flags & (LRE_FLAG.GLOBAL | LRE_FLAG.STICKY | LRE_FLAG.MULTILINE)) return undefined;
  const states: State[] = [];
  const state = (): number => {
    if (states.length >= MAX_STATES) throw new RegexUnsupported("too many states");
    return states.push({ eps: [], edges: [] }) - 1;
  };
  const em = new Emitter(flags);
  /** adds the states that read `n` after `from`; returns the one reached */
  const build = (n: RNode, from: number): number => {
    switch (n.t) {
      case "set": {
        const to = state();
        states[from]!.edges.push([em.ranges(n), to]);
        return to;
      }
      case "cat":
        return n.items.reduce((at, x) => build(x, at), from);
      case "alt": {
        const end = state();
        for (const a of n.alts) {
          const s = state();
          states[from]!.eps.push(s);
          states[build(a, s)]!.eps.push(end);
        }
        return end;
      }
      case "rep": {
        const { min, max } = n;
        if (min > MAX_COPIES || max < min || (max !== Infinity && max > MAX_COPIES)) throw new RegexUnsupported("repetition");
        let at = from;
        for (let i = 0; i < min; i++) at = build(n.node, at);
        if (max === Infinity) {
          const loop = state();
          states[at]!.eps.push(loop);
          states[build(n.node, loop)]!.eps.push(loop);
          return loop;
        }
        const end = state();
        for (let i = min; i < max; i++) {
          states[at]!.eps.push(end);
          at = build(n.node, at);
        }
        states[at]!.eps.push(end);
        return end;
      }
      default:
        throw new RegexUnsupported("anchor inside the pattern");
    }
  };
  try {
    const root = new Parser(source, flags).parse();
    const start = state();
    const accept = state();
    for (const a of root.t === "alt" ? root.alts : [root]) {
      const items = a.t === "cat" ? [...a.items] : [a];
      let bol = false;
      let eol = false;
      while (items[0]?.t === "bol") {
        items.shift();
        bol = true;
      }
      while (items[items.length - 1]?.t === "eol") {
        items.pop();
        eol = true;
      }
      if (!bol || !eol) return undefined;
      const s = state();
      states[start]!.eps.push(s);
      states[build({ t: "cat", items }, s)]!.eps.push(accept);
    }
    return { states, start, accept };
  } catch (e) {
    if (e instanceof RegexUnsupported) return undefined;
    throw e;
  }
}

/**
 * Whether every string made of one member of each of `sets`, in order, matches
 * the pattern; undefined if that was not decided (the pattern is not anchored
 * at both ends, or is too large).
 */
export function regexMatchesAll(
  source: string,
  flags: number,
  sets: readonly (readonly (readonly [number, number])[])[],
): boolean | undefined {
  const key = `${flags}/${source}`;
  let nfa = nfas.get(key);
  if (nfa === undefined) nfas.set(key, (nfa = wholeNfa(source, flags) ?? null));
  if (!nfa) return undefined;
  const { states, start, accept } = nfa;
  const closure = (from: number[]): number[] => {
    const seen = new Set(from);
    for (const s of seen) for (const t of states[s]!.eps) seen.add(t);
    return [...seen].sort((a, b) => a - b);
  };
  // the sets of states the strings read so far can have led to
  let family = [closure([start])];
  for (const set of sets) {
    // no character at all: the caller's mistake, not every string's match
    if (!set.length) return undefined;
    const next = new Map<string, number[]>();
    const moves = new Map<string, number[]>();
    for (const from of family) {
      const edges = from.flatMap((s) => states[s]!.edges);
      // between two cuts, every character moves the same way
      const cuts = [...new Set(edges.flatMap(([r]) => r.flatMap(([a, b]) => [a, b + 1])))].sort((a, b) => a - b);
      for (const [lo, hi] of set) {
        for (const c of [lo, ...cuts.filter((x) => x > lo && x <= hi)]) {
          const to = edges.filter(([r]) => r.some(([a, b]) => a <= c && c <= b)).map(([, t]) => t);
          // a string that leaves no state does not match, whatever follows
          if (!to.length) return false;
          const id = to.join();
          let into = moves.get(id);
          if (!into) moves.set(id, (into = closure(to)));
          next.set(into.join(), into);
        }
      }
    }
    if (next.size > MAX_FAMILY) return undefined;
    family = [...next.values()];
  }
  return family.every((s) => s.includes(accept));
}
