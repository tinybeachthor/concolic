// Models: JS stand-ins for natives the engine cannot follow.
//
// The engine runs a model in place of its native when the native is called
// with a symbolic receiver or argument (see sym_models in quickjs.c). A model
// is ordinary traced JS: its branches on the input are path conditions, and
// the strings it returns are slices and concatenations of the input, so they
// keep their shadows. A model returns DECLINE (or throws) to leave the call
// to the native, as it would run without a model.
//
// Matching positions stay concrete along a path: what the solver sees is the
// comparison of each character read with what the pattern wants, and flipping
// one asks for an input that goes the other way. JSON.stringify joins the
// strings and numbers of a value with punctuation, so its text keeps theirs.
//
// The file also loads in Node, where it returns the models without
// registering them (the tests compare each against its native).
(function (cc) {
  "use strict";

  const DECLINE = Object.freeze({ declined: true });

  class Unsupported extends Error {}

  // ---- character sets: flat [lo, hi, lo, hi, ...], sorted and merged ----------

  const MAXC = 0xffff;
  const DIGIT = [48, 57];
  const WORD = [48, 57, 65, 90, 95, 95, 97, 122];
  const SPACE = [9, 13, 32, 32, 160, 160, 0x1680, 0x1680, 0x2000, 0x200a, 0x2028, 0x2029,
    0x202f, 0x202f, 0x205f, 0x205f, 0x3000, 0x3000, 0xfeff, 0xfeff];
  const LINE = [10, 10, 13, 13, 0x2028, 0x2029];

  function normalize(r) {
    const pairs = [];
    for (let j = 0; j < r.length; j += 2) pairs.push([r[j], r[j + 1]]);
    pairs.sort((a, b) => a[0] - b[0]);
    const out = [];
    for (const [lo, hi] of pairs) {
      if (out.length && lo <= out[out.length - 1] + 1) {
        if (hi > out[out.length - 1]) out[out.length - 1] = hi;
      } else out.push(lo, hi);
    }
    return out;
  }

  function complement(r) {
    const out = [];
    let next = 0;
    r = normalize(r);
    for (let j = 0; j < r.length; j += 2) {
      if (r[j] > next) out.push(next, r[j] - 1);
      next = r[j + 1] + 1;
    }
    if (next <= MAXC) out.push(next, MAXC);
    return out;
  }

  /** the ranges with the other case of every ASCII letter in them added */
  function foldRanges(r) {
    const out = r.slice();
    for (let j = 0; j < r.length; j += 2) {
      const lo = r[j], hi = r[j + 1];
      const aLo = Math.max(lo, 65), aHi = Math.min(hi, 90);
      if (aLo <= aHi) out.push(aLo + 32, aHi + 32);
      const bLo = Math.max(lo, 97), bHi = Math.min(hi, 122);
      if (bLo <= bHi) out.push(bLo - 32, bHi - 32);
    }
    return normalize(out);
  }

  // ---- the pattern ---------------------------------------------------------------
  //
  // Nodes: char {c}, set {r, neg}, dot, seq {items}, alt {alts}, group {n, node},
  // rep {node, min, max, greedy, capLo, capHi}, bol, eol, wordb {neg}, look
  // {node, neg} (ahead), backref {n}. Syntax as in annex B (no u or v flag).

  function parsePattern(src) {
    const n = src.length;
    let pos = 0;
    let ngroups = 0;
    let nonAscii = false;

    // how many capture groups there are, for \N to be a reference
    let total = 0;
    for (let j = 0, inClass = false; j < n; j++) {
      const ch = src[j];
      if (ch === "\\") j++;
      else if (inClass) inClass = ch !== "]";
      else if (ch === "[") inClass = true;
      else if (ch === "(" && src[j + 1] !== "?") total++;
    }

    const isDigit = (ch) => ch !== undefined && ch >= "0" && ch <= "9";
    const isOctal = (ch) => ch !== undefined && ch >= "0" && ch <= "7";
    const isHex = (ch) => ch !== undefined && /^[0-9a-fA-F]$/.test(ch);
    const lit = (c) => {
      if (c > 127) nonAscii = true;
      return { t: "char", c };
    };

    /** a legacy octal escape at pos (on its first digit) */
    function octal() {
      let v = src.charCodeAt(pos) - 48;
      pos++;
      if (isOctal(src[pos])) {
        const d2 = v * 8 + (src.charCodeAt(pos) - 48);
        pos++;
        v = d2;
        if (v <= 31 && isOctal(src[pos])) {
          v = v * 8 + (src.charCodeAt(pos) - 48);
          pos++;
        }
      }
      return v;
    }

    /** the escape after a backslash that stands for one character (pos is on it) */
    function charEscape(inClass) {
      const c = src[pos];
      switch (c) {
        case "t": pos++; return 9;
        case "n": pos++; return 10;
        case "v": pos++; return 11;
        case "f": pos++; return 12;
        case "r": pos++; return 13;
        case "0":
          if (!isDigit(src[pos + 1])) { pos++; return 0; }
          return octal();
        case "c": {
          const l = src[pos + 1];
          if (l !== undefined && /^[A-Za-z]$/.test(l)) { pos += 2; return l.charCodeAt(0) & 31; }
          if (inClass && l !== undefined && (isDigit(l) || l === "_")) { pos += 2; return l.charCodeAt(0) & 31; }
          return 92; // a backslash; the c stays
        }
        case "x":
          if (isHex(src[pos + 1]) && isHex(src[pos + 2])) {
            const v = parseInt(src.slice(pos + 1, pos + 3), 16);
            pos += 3;
            return v;
          }
          pos++;
          return 120;
        case "u":
          if (isHex(src[pos + 1]) && isHex(src[pos + 2]) && isHex(src[pos + 3]) && isHex(src[pos + 4])) {
            const v = parseInt(src.slice(pos + 1, pos + 5), 16);
            pos += 5;
            return v;
          }
          pos++;
          return 117;
        default:
          if (isOctal(c)) return octal();
          pos++;
          return c.charCodeAt(0);
      }
    }

    /** \d \D \s \S \w \W at pos: the ranges they stand for, else undefined */
    function classEscape() {
      const c = src[pos];
      let r;
      if (c === "d") r = DIGIT;
      else if (c === "D") r = complement(DIGIT);
      else if (c === "s") r = SPACE;
      else if (c === "S") r = complement(SPACE);
      else if (c === "w") r = WORD;
      else if (c === "W") r = complement(WORD);
      else return undefined;
      pos++;
      return r;
    }

    function cls() {
      pos++; // [
      let neg = false;
      if (src[pos] === "^") { neg = true; pos++; }
      const r = [];
      const atom = () => {
        if (src[pos] === "\\") {
          pos++;
          if (pos >= n) throw new Unsupported("bad escape");
          const set = classEscape();
          if (set) return { set };
          if (src[pos] === "b") { pos++; return { code: 8 }; }
          if (src[pos] === "-") { pos++; return { code: 45 }; }
          if (src[pos] === "k") { pos++; return { code: 107 }; }
          if (isDigit(src[pos]) && src[pos] !== "0" && !isOctal(src[pos])) { const c = src.charCodeAt(pos); pos++; return { code: c }; }
          return { code: charEscape(true) };
        }
        const c = src.charCodeAt(pos);
        pos++;
        return { code: c };
      };
      const add = (a) => {
        if (a.set) r.push(...a.set);
        else {
          if (a.code > 127) nonAscii = true;
          r.push(a.code, a.code);
        }
      };
      while (pos < n && src[pos] !== "]") {
        const a = atom();
        if (src[pos] === "-" && pos + 1 < n && src[pos + 1] !== "]") {
          pos++;
          const b = atom();
          if (a.set || b.set) {
            add(a);
            add({ code: 45 });
            add(b);
          } else {
            if (a.code > b.code) throw new Unsupported("range out of order");
            if (b.code > 127) nonAscii = true;
            if (a.code > 127) nonAscii = true;
            r.push(a.code, b.code);
          }
        } else add(a);
      }
      if (pos >= n) throw new Unsupported("unterminated class");
      pos++; // ]
      return { t: "set", r: normalize(r), neg };
    }

    function atomEscape() {
      pos++; // the backslash
      if (pos >= n) throw new Unsupported("bad escape");
      const set = classEscape();
      if (set) return { t: "set", r: set, neg: false };
      const c = src[pos];
      if (c >= "1" && c <= "9") {
        let e = pos;
        while (isDigit(src[e])) e++;
        const num = parseInt(src.slice(pos, e), 10);
        if (num <= total) {
          pos = e;
          return { t: "backref", n: num };
        }
        if (c === "8" || c === "9") {
          pos++;
          return lit(c.charCodeAt(0));
        }
        return lit(octal());
      }
      return lit(charEscape(false));
    }

    function quant(atom, firstGroup) {
      let min, max;
      const c = src[pos];
      if (c === "*") { min = 0; max = Infinity; pos++; }
      else if (c === "+") { min = 1; max = Infinity; pos++; }
      else if (c === "?") { min = 0; max = 1; pos++; }
      else if (c === "{") {
        const m = /^\{(\d+)(,(\d*))?\}/.exec(src.slice(pos));
        if (!m) return atom;
        min = parseInt(m[1], 10);
        max = m[2] ? (m[3] === "" ? Infinity : parseInt(m[3], 10)) : min;
        if (max < min) throw new Unsupported("numbers out of order in quantifier");
        pos += m[0].length;
      } else return atom;
      let greedy = true;
      if (src[pos] === "?") { greedy = false; pos++; }
      return { t: "rep", node: atom, min, max, greedy, capLo: firstGroup + 1, capHi: ngroups };
    }

    function term() {
      const ch = src[pos];
      const firstGroup = ngroups;
      let atom;
      if (ch === "^") { pos++; return { t: "bol" }; }
      if (ch === "$") { pos++; return { t: "eol" }; }
      if (ch === "(") {
        if (src.startsWith("(?=", pos) || src.startsWith("(?!", pos)) {
          const neg = src[pos + 2] === "!";
          pos += 3;
          const d = disj();
          if (src[pos] !== ")") throw new Unsupported("unterminated group");
          pos++;
          atom = { t: "look", node: d, neg };
        } else if (src.startsWith("(?:", pos)) {
          pos += 3;
          const d = disj();
          if (src[pos] !== ")") throw new Unsupported("unterminated group");
          pos++;
          atom = { t: "group", n: 0, node: d };
        } else if (src[pos + 1] === "?") {
          throw new Unsupported("group syntax");
        } else {
          pos++;
          const idx = ++ngroups;
          const d = disj();
          if (src[pos] !== ")") throw new Unsupported("unterminated group");
          pos++;
          atom = { t: "group", n: idx, node: d };
        }
      } else if (ch === "\\") {
        if (src[pos + 1] === "b" || src[pos + 1] === "B") {
          const neg = src[pos + 1] === "B";
          pos += 2;
          return { t: "wordb", neg };
        }
        atom = atomEscape();
      } else if (ch === "[") atom = cls();
      else if (ch === ".") { pos++; atom = { t: "dot" }; }
      else if (ch === "*" || ch === "+" || ch === "?") throw new Unsupported("nothing to repeat");
      else {
        pos++;
        atom = lit(src.charCodeAt(pos - 1));
      }
      return quant(atom, firstGroup);
    }

    function alt() {
      const items = [];
      while (pos < n && src[pos] !== "|" && src[pos] !== ")") items.push(term());
      return items.length === 1 ? items[0] : { t: "seq", items };
    }

    function disj() {
      const alts = [alt()];
      while (src[pos] === "|") {
        pos++;
        alts.push(alt());
      }
      return alts.length === 1 ? alts[0] : { t: "alt", alts };
    }

    const node = disj();
    if (pos < n) throw new Unsupported("unmatched )");
    if (/\(\?<[^=!]/.test(src)) throw new Unsupported("named group"); // also in a class, harmlessly
    if (/\(\?<[=!]/.test(src)) throw new Unsupported("lookbehind");
    return { node, ngroups, nonAscii };
  }

  // ---- the matcher: continuation-passing closures over the shared state ----------
  //
  // A matcher is (i, k) => boolean: it matches at i and, for each way it can,
  // asks k(end). Results are plain true/false, so the only symbolic branches
  // are the tests of the input (a symbolic boolean must not be returned: the
  // caller's `if` would record the same condition again).

  let S = ""; // the subject
  let N = 0; // its length
  let CHARS = []; // its characters (one-unit strings), read as needed
  let READ = 0; // how many are read
  let CAPS = []; // start and end of every group, -1 if unset
  let END = 0; // where the last match ended

  /** the character at i (the caller has seen i < N) */
  function at(i) {
    while (READ <= i) {
      CHARS[READ] = S.charAt(READ);
      READ++;
    }
    return CHARS[i];
  }

  const hex4 = (c) => "\\u" + (c + 0x10000).toString(16).slice(1);

  /**
   * A test of one character against the set: one condition on the input, which
   * the solver can answer with any member (a comparison of the code against
   * each range would be one per range). The built-in RegExp.prototype.test
   * of a plain RegExp is what the engine follows.
   */
  function setPred(r, neg) {
    if (r.length === 2 && r[0] === r[1]) {
      const v = String.fromCharCode(r[0]);
      return neg ? (ch) => ch !== v : (ch) => ch === v;
    }
    let src = neg ? "[^" : "[";
    for (let j = 0; j < r.length; j += 2) src += r[j] === r[j + 1] ? hex4(r[j]) : hex4(r[j]) + "-" + hex4(r[j + 1]);
    const rx = new RegExp(src + "]");
    return (ch) => rx.test(ch);
  }

  const isWordCh = setPred(WORD, false);
  const isLineCh = setPred(LINE, false);

  /** a predicate on a code unit for a node that matches one character, or null */
  function predOf(node, f) {
    if (node.t === "char") {
      const c = node.c;
      if (f.i && ((c >= 65 && c <= 90) || (c >= 97 && c <= 122))) return setPred(foldRanges([c, c]), false);
      return setPred([c, c], false);
    }
    if (node.t === "set") return setPred(f.i ? foldRanges(node.r) : node.r, node.neg);
    if (node.t === "dot") return f.s ? null : setPred(LINE, true);
    return null;
  }

  function single(node) {
    return node.t === "char" || node.t === "set" || node.t === "dot";
  }

  function clearCaps(lo, hi) {
    const saved = [];
    for (let g = lo; g <= hi; g++) {
      saved.push(CAPS[2 * g], CAPS[2 * g + 1]);
      CAPS[2 * g] = -1;
      CAPS[2 * g + 1] = -1;
    }
    return saved;
  }

  function restoreCaps(lo, hi, saved) {
    for (let g = lo, j = 0; g <= hi; g++, j += 2) {
      CAPS[2 * g] = saved[j];
      CAPS[2 * g + 1] = saved[j + 1];
    }
  }

  function compile(node, f) {
    switch (node.t) {
      case "char":
      case "set":
      case "dot": {
        const pred = predOf(node, f);
        if (pred === null) {
          return (i, k) => {
            if (i < N) return k(i + 1);
            return false;
          };
        }
        return (i, k) => {
          if (i < N) {
            if (pred(at(i))) return k(i + 1);
          }
          return false;
        };
      }
      case "seq": {
        const ms = node.items.map((x) => compile(x, f));
        if (ms.length === 0) return (i, k) => k(i);
        let m = ms[ms.length - 1];
        for (let j = ms.length - 2; j >= 0; j--) {
          const a = ms[j], b = m;
          m = (i, k) => a(i, (x) => b(x, k));
        }
        return m;
      }
      case "alt": {
        const ms = node.alts.map((x) => compile(x, f));
        return (i, k) => {
          for (let j = 0; j < ms.length; j++) {
            if (ms[j](i, k)) return true;
          }
          return false;
        };
      }
      case "group": {
        const m = compile(node.node, f);
        const g = node.n;
        if (g === 0) return m;
        return (i, k) =>
          m(i, (j) => {
            const os = CAPS[2 * g], oe = CAPS[2 * g + 1];
            CAPS[2 * g] = i;
            CAPS[2 * g + 1] = j;
            if (k(j)) return true;
            CAPS[2 * g] = os;
            CAPS[2 * g + 1] = oe;
            return false;
          });
      }
      case "rep":
        return compileRep(node, f);
      case "bol":
        return (i, k) => {
          if (i === 0) return k(i);
          if (f.m) {
            if (isLineCh(at(i - 1))) return k(i);
          }
          return false;
        };
      case "eol":
        return (i, k) => {
          if (i === N) return k(i);
          if (f.m) {
            if (isLineCh(at(i))) return k(i);
          }
          return false;
        };
      case "wordb": {
        const neg = node.neg;
        return (i, k) => {
          let a = false, b = false;
          if (i > 0) {
            if (isWordCh(at(i - 1))) a = true;
          }
          if (i < N) {
            if (isWordCh(at(i))) b = true;
          }
          if ((a !== b) !== neg) return k(i);
          return false;
        };
      }
      case "look": {
        const m = compile(node.node, f);
        const neg = node.neg;
        // every group the lookahead holds, for undoing what it set
        return (i, k) => {
          const saved = CAPS.slice();
          const r = m(i, () => true);
          if (neg) {
            CAPS = saved;
            if (r) return false;
            return k(i);
          }
          if (!r) {
            CAPS = saved;
            return false;
          }
          if (k(i)) return true;
          CAPS = saved;
          return false;
        };
      }
      case "backref": {
        const g = node.n;
        return (i, k) => {
          const s = CAPS[2 * g], e = CAPS[2 * g + 1];
          if (s < 0 || e < 0) return k(i);
          const len = e - s;
          if (i + len > N) return false;
          for (let t = 0; t < len; t++) {
            const a = at(s + t), b = at(i + t);
            if (f.i) {
              if (a.toLowerCase() !== b.toLowerCase()) return false;
            } else if (a !== b) return false;
          }
          return k(i + len);
        };
      }
    }
    throw new Unsupported("node " + node.t);
  }

  function compileRep(node, f) {
    const { min, max, greedy } = node;
    if (single(node.node)) {
      const pred = predOf(node.node, f);
      if (greedy) {
        return (i, k) => {
          let n = 0;
          if (pred === null) {
            // any character: as many as there are
            while (n < max && i + n < N) n++;
          } else {
            while (n < max && i + n < N && pred(at(i + n))) n++;
          }
          while (n >= min) {
            if (k(i + n)) return true;
            n--;
          }
          return false;
        };
      }
      return (i, k) => {
        let n = 0;
        while (n < min) {
          if (!(i + n < N)) return false;
          if (pred !== null && !pred(at(i + n))) return false;
          n++;
        }
        for (;;) {
          if (k(i + n)) return true;
          if (n >= max) return false;
          if (!(i + n < N)) return false;
          if (pred !== null && !pred(at(i + n))) return false;
          n++;
        }
      };
    }
    const m = compile(node.node, f);
    const lo = node.capLo, hi = node.capHi;
    const rm = (i, k, mn, mx) => {
      if (mx === 0) return k(i);
      const d = (j) => {
        if (mn === 0 && j === i) return false;
        return rm(j, k, mn === 0 ? 0 : mn - 1, mx === Infinity ? Infinity : mx - 1);
      };
      if (mn !== 0) {
        const saved = clearCaps(lo, hi);
        if (m(i, d)) return true;
        restoreCaps(lo, hi, saved);
        return false;
      }
      if (!greedy) {
        if (k(i)) return true;
        const saved = clearCaps(lo, hi);
        if (m(i, d)) return true;
        restoreCaps(lo, hi, saved);
        return false;
      }
      const saved = clearCaps(lo, hi);
      if (m(i, d)) return true;
      restoreCaps(lo, hi, saved);
      return k(i);
    };
    return (i, k) => rm(i, k, min, max);
  }

  const done = (j) => {
    END = j;
    return true;
  };

  function freshCaps(ngroups) {
    const caps = [];
    for (let j = 0; j < 2 * (ngroups + 1); j++) caps[j] = -1;
    return caps;
  }

  /** the first match at or after li (only at li if sticky): start in MS, end in END, groups in CAPS */
  let MS = 0;
  const MAX_SCAN = 2048;
  function scan(rc, str, li) {
    S = str;
    N = str.length;
    // a long string is a condition for each character: left to the native
    if (N > MAX_SCAN) throw new Unsupported("long subject");
    CHARS = [];
    READ = 0;
    for (let st = li; st <= N; st++) {
      CAPS = freshCaps(rc.ngroups);
      if (rc.prog(st, done)) {
        MS = st;
        CAPS[0] = st;
        CAPS[1] = END;
        return true;
      }
      if (rc.y) break;
    }
    return false;
  }

  // ---- compiled patterns --------------------------------------------------------

  const regexpProto = RegExp.prototype;
  const nativeExec = regexpProto.exec;
  const symReplace = regexpProto[Symbol.replace];
  const symMatch = regexpProto[Symbol.match];
  const symSearch = regexpProto[Symbol.search];
  const symSplit = regexpProto[Symbol.split];
  const objToString = Object.prototype.toString;
  const cache = new Map();

  function build(source, flags) {
    const f = { g: false, i: false, m: false, s: false, y: false };
    for (let j = 0; j < flags.length; j++) {
      const c = flags[j];
      if (c === "g") f.g = true;
      else if (c === "i") f.i = true;
      else if (c === "m") f.m = true;
      else if (c === "s") f.s = true;
      else if (c === "y") f.y = true;
      else throw new Unsupported("flag " + c);
    }
    const p = parsePattern(source);
    if (f.i && p.nonAscii) throw new Unsupported("case folding beyond ASCII");
    return { prog: compile(p.node, f), ngroups: p.ngroups, g: f.g, y: f.y };
  }

  /** the compiled pattern of a built-in RegExp whose exec is the built-in, or null */
  function compiled(rx) {
    if (typeof rx !== "object" || rx === null || objToString.call(rx) !== "[object RegExp]") return null;
    if (rx.exec !== nativeExec) return null;
    const source = rx.source, flags = rx.flags;
    const key = flags + "/" + source;
    let rc = cache.get(key);
    if (rc === undefined) {
      try {
        rc = build(source, flags);
      } catch (e) {
        if (!(e instanceof Unsupported)) throw e;
        rc = null;
      }
      cache.set(key, rc);
    }
    return rc;
  }

  /** RegExpBuiltinExec up to the array: lastIndex read and written as it does, the match in CAPS or false */
  function execAt(rx, rc, str) {
    const raw = rx.lastIndex;
    if (typeof raw !== "number") throw new Unsupported("lastIndex");
    let li = raw > 0 ? Math.floor(raw) : 0;
    const sticky = rc.g || rc.y;
    if (!sticky) li = 0;
    if (scan(rc, str, li)) {
      if (sticky) rx.lastIndex = END;
      return true;
    }
    if (sticky) rx.lastIndex = 0;
    return false;
  }

  function strOf(x) {
    return typeof x === "string" ? x : String(x);
  }

  /** the substring of group g of the last match, or undefined */
  function group(str, g) {
    const s = CAPS[2 * g], e = CAPS[2 * g + 1];
    if (s < 0 || e < 0) return undefined;
    return str.slice(s, e);
  }

  function matchArray(str, rc) {
    const a = [str.slice(CAPS[0], CAPS[1])];
    for (let g = 1; g <= rc.ngroups; g++) a[g] = group(str, g);
    a.index = MS;
    a.input = str;
    a.groups = undefined;
    return a;
  }

  // ---- RegExp.prototype methods --------------------------------------------------

  function exec(arg) {
    const rc = compiled(this);
    if (rc === null) return DECLINE;
    const str = strOf(arg);
    if (!execAt(this, rc, str)) return null;
    return matchArray(str, rc);
  }

  function test(arg) {
    const rc = compiled(this);
    if (rc === null) return DECLINE;
    return execAt(this, rc, strOf(arg));
  }

  /** GetSubstitution for a replacement without named groups */
  function substitute(matched, str, position, caps, tail, ncaps, rep) {
    if (rep.indexOf("$") === -1) return rep;
    let out = "";
    const len = rep.length;
    for (let j = 0; j < len; j++) {
      const c = rep.charCodeAt(j);
      if (c !== 36 || j + 1 >= len) {
        out += rep[j];
        continue;
      }
      const d = rep.charCodeAt(j + 1);
      if (d === 36) { out += "$"; j++; }
      else if (d === 38) { out += matched; j++; }
      else if (d === 96) { out += str.slice(0, position); j++; }
      else if (d === 39) { out += tail; j++; }
      else if (d >= 48 && d <= 57) {
        let num = d - 48, used = 1;
        if (j + 2 < len) {
          const e = rep.charCodeAt(j + 2);
          if (e >= 48 && e <= 57) {
            const two = num * 10 + (e - 48);
            if (two >= 1 && two <= ncaps) {
              num = two;
              used = 2;
            }
          }
        }
        if (num >= 1 && num <= ncaps) {
          const v = caps[num - 1];
          if (v !== undefined) out += v;
          j += used;
        } else out += "$";
      } else out += "$";
    }
    return out;
  }

  /** the string with the callback's (or the replacement's) text where each match was */
  function callReplacer(rep, args) {
    switch (args.length) {
      case 1: return rep(args[0]);
      case 2: return rep(args[0], args[1]);
      case 3: return rep(args[0], args[1], args[2]);
      case 4: return rep(args[0], args[1], args[2], args[3]);
      case 5: return rep(args[0], args[1], args[2], args[3], args[4]);
      case 6: return rep(args[0], args[1], args[2], args[3], args[4], args[5]);
      case 7: return rep(args[0], args[1], args[2], args[3], args[4], args[5], args[6]);
      case 8: return rep(args[0], args[1], args[2], args[3], args[4], args[5], args[6], args[7]);
      default: return rep.apply(undefined, args);
    }
  }

  function replaceWith(rx, rc, str, rep) {
    const fn = typeof rep === "function";
    const repStr = fn ? "" : strOf(rep);
    const all = rc.g;
    if (all) rx.lastIndex = 0;
    // the matches first, as the specification does: the callback runs after
    const found = [];
    try {
      for (;;) {
        if (!execAt(rx, rc, str)) break;
        found.push(CAPS.slice());
        if (!all) break;
        if (CAPS[1] === CAPS[0]) rx.lastIndex = rx.lastIndex + 1;
      }
    } catch (e) {
      return DECLINE;
    }
    let out = "";
    let next = 0;
    for (let m = 0; m < found.length; m++) {
      const caps = found[m];
      const position = caps[0];
      const matched = str.slice(position, caps[1]);
      const groups = [];
      for (let g = 1; g <= rc.ngroups; g++) {
        const s = caps[2 * g], e = caps[2 * g + 1];
        groups[g - 1] = s < 0 || e < 0 ? undefined : str.slice(s, e);
      }
      let replacement;
      if (fn) {
        const args = [matched];
        for (let g = 0; g < groups.length; g++) args[g + 1] = groups[g];
        args[groups.length + 1] = position;
        args[groups.length + 2] = str;
        replacement = strOf(callReplacer(rep, args));
      } else {
        replacement = substitute(matched, str, position, groups, str.slice(caps[1]), groups.length, repStr);
      }
      if (position >= next) {
        out += str.slice(next, position) + replacement;
        next = caps[1];
      }
    }
    return found.length === 0 ? str : out + str.slice(next);
  }

  function regexpReplace(arg, rep) {
    const rc = compiled(this);
    if (rc === null) return DECLINE;
    return replaceWith(this, rc, strOf(arg), rep);
  }

  function matchWith(rx, rc, str) {
    if (!rc.g) {
      if (!execAt(rx, rc, str)) return null;
      return matchArray(str, rc);
    }
    rx.lastIndex = 0;
    const out = [];
    let n = 0;
    for (;;) {
      if (!execAt(rx, rc, str)) break;
      out[n++] = str.slice(CAPS[0], CAPS[1]);
      if (CAPS[1] === CAPS[0]) rx.lastIndex = rx.lastIndex + 1;
    }
    return n === 0 ? null : out;
  }

  function regexpMatch(arg) {
    const rc = compiled(this);
    if (rc === null) return DECLINE;
    return matchWith(this, rc, strOf(arg));
  }

  function searchWith(rx, rc, str) {
    const prev = rx.lastIndex;
    rx.lastIndex = 0;
    const found = execAt(rx, rc, str);
    const index = found ? MS : -1;
    rx.lastIndex = prev;
    return index;
  }

  function regexpSearch(arg) {
    const rc = compiled(this);
    if (rc === null) return DECLINE;
    return searchWith(this, rc, strOf(arg));
  }

  function splitWith(rx, rc, str, limit) {
    const lim = limit === undefined ? 4294967295 : limit >>> 0;
    const out = [];
    let n = 0;
    if (lim === 0) return out;
    const size = str.length;
    // the sticky matches the specification makes with a copy of the RegExp
    const probe = { prog: rc.prog, ngroups: rc.ngroups, g: false, y: true };
    if (size === 0) {
      if (scan(probe, str, 0)) return out;
      out[0] = str;
      return out;
    }
    let p = 0;
    let q = 0;
    while (q < size) {
      if (scan(probe, str, q) && END !== p) {
        out[n++] = str.slice(p, q);
        if (n === lim) return out;
        p = END;
        for (let g = 1; g <= rc.ngroups; g++) {
          out[n++] = group(str, g);
          if (n === lim) return out;
        }
        q = p;
      } else q++;
    }
    out[n++] = str.slice(p);
    return out;
  }

  function regexpSplit(arg, limit) {
    const rc = compiled(this);
    if (rc === null || this.constructor !== RegExp) return DECLINE;
    if (limit !== undefined && typeof limit !== "number") return DECLINE;
    return splitWith(this, rc, strOf(arg), limit);
  }

  // ---- String.prototype methods --------------------------------------------------

  /** the RegExp a method's argument stands for, if its own method is the built-in */
  function regexpArg(x, sym, native) {
    if (typeof x !== "object" || x === null) return null;
    if (x[sym] !== native) return null;
    return compiled(x);
  }

  function stringReplace(self, search, rep, all) {
    if (self === null || self === undefined) return DECLINE;
    const str = strOf(self);
    if (typeof search === "object" && search !== null) {
      const rc = regexpArg(search, Symbol.replace, symReplace);
      if (rc === null) return DECLINE;
      if (all && !rc.g) return DECLINE; // throws
      return replaceWith(search, rc, str, rep);
    }
    if (typeof search === "symbol") return DECLINE;
    const needle = strOf(search);
    const fn = typeof rep === "function";
    const repStr = fn ? "" : strOf(rep);
    let out = "";
    let next = 0;
    let pos = str.indexOf(needle);
    if (pos === -1) return str;
    const step = needle.length === 0 ? 1 : needle.length;
    while (pos !== -1) {
      const replacement = fn
        ? strOf(rep(needle, pos, str))
        : substitute(needle, str, pos, [], str.slice(pos + needle.length), 0, repStr);
      out += str.slice(next, pos) + replacement;
      next = pos + needle.length;
      if (!all) break;
      if (pos + step > str.length) break;
      pos = str.indexOf(needle, pos + step);
    }
    return out + str.slice(next);
  }

  function replace(search, rep) {
    return stringReplace(this, search, rep, false);
  }

  function replaceAll(search, rep) {
    return stringReplace(this, search, rep, true);
  }

  function stringMatch(arg) {
    if (this === null || this === undefined) return DECLINE;
    const rc = regexpArg(arg, Symbol.match, symMatch);
    if (rc === null) return DECLINE;
    return matchWith(arg, rc, strOf(this));
  }

  function stringSearch(arg) {
    if (this === null || this === undefined) return DECLINE;
    const rc = regexpArg(arg, Symbol.search, symSearch);
    if (rc === null) return DECLINE;
    return searchWith(arg, rc, strOf(this));
  }

  function stringSplit(sep, limit) {
    if (this === null || this === undefined) return DECLINE;
    if (limit !== undefined && typeof limit !== "number") return DECLINE;
    const str = strOf(this);
    if (typeof sep === "object" && sep !== null) {
      const rc = regexpArg(sep, Symbol.split, symSplit);
      if (rc === null || sep.constructor !== RegExp) return DECLINE;
      return splitWith(sep, rc, str, limit);
    }
    if (typeof sep === "symbol") return DECLINE;
    const lim = limit === undefined ? 4294967295 : limit >>> 0;
    const out = [];
    let n = 0;
    if (lim === 0) return out;
    if (sep === undefined) {
      out[0] = str;
      return out;
    }
    const needle = strOf(sep);
    const size = str.length;
    if (size === 0) {
      if (needle.length === 0) return out;
      out[0] = str;
      return out;
    }
    if (needle.length === 0) {
      for (let j = 0; j < size && n < lim; j++) out[n++] = str[j];
      return out;
    }
    let p = 0;
    let q = str.indexOf(needle);
    while (q !== -1) {
      out[n++] = str.slice(p, q);
      if (n === lim) return out;
      p = q + needle.length;
      q = str.indexOf(needle, p);
    }
    out[n++] = str.slice(p);
    return out;
  }

  // ---- JSON.stringify ------------------------------------------------------------

  // the helpers that drop shadows (see ccrun.c); in Node there are none
  const plain = cc ? cc.plain : (v) => v;
  const pinned = cc ? cc.pinned : (v) => v;
  const finite = cc ? cc.finite : (v) => Number.isFinite(v);

  const MAX_JSON_DEPTH = 8;
  const MAX_JSON_VALUES = 500;
  // What JSON writes as an escape. A condition for each character of a symbolic
  // string: one condition on the whole string costs far more to solve, since
  // every later query then carries it for strings of every length.
  // Lone surrogates are escaped too, but are not asked of the solver.
  const ESCAPED_CHAR = /^["\\\u0000-\u001f]$/;

  /** a string as JSON writes it */
  function quoted(s) {
    // where the escapes are is a condition for each character
    const raw = plain(s);
    if (raw.length > MAX_SCAN) throw new Unsupported("long string");
    let out = '"';
    let from = 0;
    const n = s.length;
    for (let j = 0; j < n; j++) {
      if (!ESCAPED_CHAR.test(s.charAt(j))) {
        const r = raw.charCodeAt(j);
        if (r < 0xd800 || r > 0xdfff) continue;
      }
      const c = s.charCodeAt(j);
      let esc;
      if (c === 34) esc = '\\"';
      else if (c === 92) esc = "\\\\";
      else {
        // a control character or a surrogate: written from the run's own value
        const k = pinned(c);
        if (k >= 0xd800 && k <= 0xdbff && j + 1 < n) {
          const low = pinned(s.charCodeAt(j + 1));
          if (low >= 0xdc00 && low <= 0xdfff) {
            j++; // a pair is written as it is
            continue;
          }
        }
        if (k === 8) esc = "\\b";
        else if (k === 9) esc = "\\t";
        else if (k === 10) esc = "\\n";
        else if (k === 12) esc = "\\f";
        else if (k === 13) esc = "\\r";
        else esc = "\\u" + (0x10000 + k).toString(16).slice(1);
      }
      out += s.slice(from, j) + esc;
      from = j + 1;
    }
    return from === 0 ? '"' + s + '"' : out + s.slice(from) + '"';
  }

  /** the indentation `space` stands for */
  function gapOf(space) {
    const k = pinned(space);
    if (typeof k === "number") return "          ".slice(0, Math.max(0, Math.trunc(k) || 0));
    if (typeof k === "string") return k.slice(0, 10);
    // (another object is ignored, as an array is)
    if (k instanceof Number || k instanceof String) throw new Unsupported("boxed space");
    return "";
  }

  // A replacer, a toJSON or a getter would run the target's code a second time
  // (the native has run it already), so those are left to the native.
  function stringify(value, replacer, space) {
    // (any other replacer is ignored, as the index is in arr.map(JSON.stringify))
    if (typeof replacer === "function" || Array.isArray(replacer)) return DECLINE;
    let gap;
    const open = []; // the objects being written, to notice a cycle
    let count = 0;

    /** the text of v, or undefined where JSON leaves it out */
    function write(v, indent) {
      if (++count > MAX_JSON_VALUES) throw new Unsupported("large value");
      // (an optional input: whether it is there is a condition)
      if (v === undefined) return undefined;
      if (v === null) return "null";
      switch (typeof v) {
        case "string": return quoted(v);
        case "number": return finite(v) ? String(v) : "null";
        case "boolean": return String(v);
        case "object": break;
        case "bigint": throw new Unsupported("bigint");
        default: return undefined; // a function or a symbol
      }
      const o = plain(v);
      if (o instanceof Number || o instanceof String || o instanceof Boolean || o instanceof BigInt) {
        throw new Unsupported("boxed value");
      }
      if (typeof o.toJSON === "function") throw new Unsupported("toJSON");
      if (typeof JSON.isRawJSON === "function" && JSON.isRawJSON(o)) throw new Unsupported("raw JSON");
      if (open.length >= MAX_JSON_DEPTH) throw new Unsupported("deep value");
      for (let j = 0; j < open.length; j++) if (open[j] === o) throw new Unsupported("cycle");
      open[open.length] = o;
      const inner = indent + gap;
      const array = Array.isArray(o);
      let body = "";
      let some = false;
      const item = (text) => {
        if (some) body += ",";
        if (gap !== "") body += "\n" + inner;
        body += text;
        some = true;
      };
      if (array) {
        // v.length, not o's: the length of an input array is symbolic
        const n = v.length;
        for (let j = 0; j < n; j++) {
          const text = write(o[j], inner);
          item(text === undefined ? "null" : text);
        }
      } else {
        const keys = Object.keys(o);
        for (let j = 0; j < keys.length; j++) {
          const k = keys[j];
          if (Object.getOwnPropertyDescriptor(o, k).get) throw new Unsupported("getter");
          const text = write(o[k], inner);
          if (text !== undefined) item(quoted(k) + (gap === "" ? ":" : ": ") + text);
        }
      }
      open.length--;
      if (some && gap !== "") body += "\n" + indent;
      return array ? "[" + body + "]" : "{" + body + "}";
    }

    try {
      gap = gapOf(space);
      return write(value, "");
    } catch (e) {
      return DECLINE;
    }
  }

  const models = {
    DECLINE,
    parsePattern,
    exec, test, regexpReplace, regexpMatch, regexpSearch, regexpSplit,
    replace, replaceAll, stringMatch, stringSearch, stringSplit,
    stringify,
  };

  if (cc) {
    cc.decline(DECLINE);
    const CHECK = 1;
    cc.model(nativeExec, exec, CHECK);
    cc.model(regexpProto.test, test, CHECK);
    cc.model(symReplace, regexpReplace, CHECK);
    cc.model(symMatch, regexpMatch, CHECK);
    cc.model(symSearch, regexpSearch, CHECK);
    cc.model(symSplit, regexpSplit, CHECK);
    cc.model(String.prototype.replace, replace, CHECK);
    cc.model(String.prototype.replaceAll, replaceAll, CHECK);
    cc.model(String.prototype.match, stringMatch, CHECK);
    cc.model(String.prototype.search, stringSearch, CHECK);
    cc.model(String.prototype.split, stringSplit, CHECK);
    // REACH: run also when only something inside the value is symbolic
    const REACH = 2;
    cc.model(JSON.stringify, stringify, CHECK | REACH);
  }
  return models;
})(typeof __cc === "object" && __cc !== null && typeof __cc.model === "function" ? __cc : undefined);
