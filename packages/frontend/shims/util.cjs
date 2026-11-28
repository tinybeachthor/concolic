"use strict";
// Small subset of node:util. Formatting follows Node for common cases; V8
// replay reports findings whose messages differ.

function inspect(v, opts) {
  const depth = opts && typeof opts.depth === "number" ? opts.depth : 2;
  const seen = new Set();
  const fmt = (x, d, top) => {
    if (typeof x === "string") return top ? x : `'${x.replace(/'/g, "\\'")}'`;
    if (typeof x === "bigint") return `${x}n`;
    if (typeof x === "symbol") return x.toString();
    if (typeof x === "function") return `[Function: ${x.name || "(anonymous)"}]`;
    if (x === null || typeof x !== "object") return Object.is(x, -0) ? "-0" : String(x);
    if (seen.has(x)) return "[Circular *1]";
    if (x instanceof Error) return x.stack || `${x.name}: ${x.message}`;
    if (x instanceof Date) return x.toISOString();
    if (x instanceof RegExp) return String(x);
    if (d > depth) return Array.isArray(x) ? "[Array]" : "[Object]";
    seen.add(x);
    let out;
    if (Array.isArray(x)) {
      out = x.length ? `[ ${x.map((e) => fmt(e, d + 1, false)).join(", ")} ]` : "[]";
    } else if (x instanceof Map) {
      out = `Map(${x.size}) {${x.size ? " " + [...x].map(([k, e]) => `${fmt(k, d + 1, false)} => ${fmt(e, d + 1, false)}`).join(", ") + " " : ""}}`;
    } else if (x instanceof Set) {
      out = `Set(${x.size}) {${x.size ? " " + [...x].map((e) => fmt(e, d + 1, false)).join(", ") + " " : ""}}`;
    } else {
      const keys = Object.keys(x);
      const key = (k) => (/^[A-Za-z_$][\w$]*$/.test(k) ? k : `'${k}'`);
      out = keys.length ? `{ ${keys.map((k) => `${key(k)}: ${fmt(x[k], d + 1, false)}`).join(", ")} }` : "{}";
    }
    seen.delete(x);
    return out;
  };
  return fmt(v, 0, false);
}

function format(f, ...args) {
  if (typeof f !== "string") return [f, ...args].map((a) => (typeof a === "string" ? a : inspect(a))).join(" ");
  let i = 0;
  let s = f.replace(/%[sdifjoOc%]/g, (m) => {
    if (m === "%%") return "%";
    if (i >= args.length) return m;
    const a = args[i++];
    switch (m) {
      case "%s": return typeof a === "string" ? a : typeof a === "object" && a !== null ? inspect(a, { depth: 0 }) : String(a);
      case "%d": return typeof a === "object" ? "NaN" : String(Number(a));
      case "%i": return String(parseInt(a, 10));
      case "%f": return String(parseFloat(a));
      case "%j": try { return JSON.stringify(a); } catch { return "[Circular]"; }
      case "%o":
      case "%O": return inspect(a);
      case "%c": return "";
    }
    return m;
  });
  for (; i < args.length; i++) s += " " + (typeof args[i] === "string" ? args[i] : inspect(args[i]));
  return s;
}

function isDeepStrictEqual(a, b) {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Object.getPrototypeOf(a) !== Object.getPrototypeOf(b)) return false;
  if (a instanceof Map) return a.size === b.size && [...a].every(([k, v]) => b.has(k) && isDeepStrictEqual(v, b.get(k)));
  if (a instanceof Set) return a.size === b.size && [...a].every((v) => b.has(v));
  if (a instanceof Date) return a.getTime() === b.getTime();
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  return ka.length === kb.length && ka.every((k) => Object.prototype.hasOwnProperty.call(b, k) && isDeepStrictEqual(a[k], b[k]));
}

function promisify(fn) {
  return (...args) => new Promise((resolve, reject) => fn(...args, (err, v) => (err ? reject(err) : resolve(v))));
}

module.exports = {
  format,
  inspect,
  isDeepStrictEqual,
  promisify,
  inherits(ctor, superCtor) {
    Object.setPrototypeOf(ctor.prototype, superCtor.prototype);
    Object.setPrototypeOf(ctor, superCtor);
  },
  deprecate: (fn) => fn,
  types: {
    isPromise: (v) => v instanceof Promise,
    isDate: (v) => v instanceof Date,
    isRegExp: (v) => v instanceof RegExp,
    isMap: (v) => v instanceof Map,
    isSet: (v) => v instanceof Set,
    isNativeError: (v) => v instanceof Error,
  },
  isArray: Array.isArray,
};
