// Evaluated once in the zygote before the target bundle.
// Defines console, the __cc namespace, and the per-run start/finish helpers
// that ccrun calls inside each forked child.
(function () {
  "use strict";
  const MAX_LOGS = 200;
  const logs = [];

  function fmt(a) {
    if (typeof a === "string") return a;
    try {
      const s = JSON.stringify(a);
      return s === undefined ? String(a) : s;
    } catch (_) {
      return String(a);
    }
  }
  const push = (level) => (...args) => {
    if (logs.length < MAX_LOGS) logs.push(level + " " + args.map(fmt).join(" "));
  };
  globalThis.console = {
    log: push("log"), info: push("info"), warn: push("warn"),
    error: push("error"), debug: push("debug"), trace: push("trace"),
  };

  function describeError(e) {
    if (e instanceof Error) {
      return { name: e.name, message: e.message, stack: String(e.stack || "") };
    }
    return { name: typeof e, message: fmt(e) };
  }

  // JSON-safe encoding of arbitrary return values.
  function encode(v) {
    try {
      const s = JSON.stringify(v, function (k, x) {
        // the value before toJSON, which turns a Date into a string
        const raw = this[k];
        if (raw instanceof Date) {
          const time = raw.getTime();
          return { $date: time === time ? time : null };
        }
        if (raw instanceof Map) return { $map: Array.from(raw) };
        if (raw instanceof Set) return { $set: Array.from(raw) };
        if (typeof x === "bigint") return { $bigint: String(x) };
        if (x === undefined) return { $undefined: true };
        if (typeof x === "number" && !Number.isFinite(x)) return { $number: String(x) };
        if (typeof x === "function") return { $function: x.name || "anonymous" };
        return x;
      });
      return s === undefined ? { $undefined: true } : JSON.parse(s);
    } catch (_) {
      return { $unserializable: String(v) };
    }
  }

  const cc = { entry: undefined, logs, current: undefined };
  globalThis.__cc = cc;

  // Facts shims report about a run (e.g. which env keys were read, in order).
  const notes = {};
  globalThis.__ccNote = (kind, value) => {
    (notes[kind] ??= []).push(value);
  };

  // ---- deterministic environment -------------------------------------------
  // Virtual clock: Date.now/performance.now advance only when a timer fires.
  let now = Date.UTC(2026, 0, 1);
  Date.now = () => now;
  if (typeof performance === "object" && performance) {
    try {
      Object.defineProperty(performance, "now", { value: () => now - Date.UTC(2026, 0, 1), configurable: true, writable: true });
    } catch (_) {
      // read-only and not configurable: leave it
    }
  }
  // Seeded Math.random (xorshift32), the same in every run.
  let seed = 0x9e3779b9 | 0;
  Math.random = () => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return (seed >>> 0) / 4294967296;
  };
  const timers = [];
  let timerSeq = 0;
  const addTimer = (fn, ms, args, repeat) => {
    const id = ++timerSeq;
    const delay = Math.max(0, Number(ms) | 0);
    timers.push({ id, at: now + delay, fn, args, every: repeat ? Math.max(1, delay) : 0 });
    return id;
  };
  const clearTimer = (id) => {
    const i = timers.findIndex((t) => t.id === id);
    if (i >= 0) timers.splice(i, 1);
  };
  globalThis.setTimeout = (fn, ms, ...args) => addTimer(fn, ms, args, false);
  globalThis.setInterval = (fn, ms, ...args) => addTimer(fn, ms, args, true);
  globalThis.setImmediate = (fn, ...args) => addTimer(fn, 0, args, false);
  globalThis.clearTimeout = clearTimer;
  globalThis.clearInterval = clearTimer;
  globalThis.clearImmediate = clearTimer;
  // Back to the start of a run: the clock, the random numbers and the timers.
  // A harness that runs two versions of the target calls it between them.
  cc.resetEnv = function () {
    now = Date.UTC(2026, 0, 1);
    seed = 0x9e3779b9 | 0;
    timers.length = 0;
    timerSeq = 0;
    pending.length = 0;
    lateTimers = 0;
  };
  // Calls of mocked async functions (see bundle.ts) wait here and settle when
  // the microtasks run out, as I/O does. Whatever waits - those calls in call
  // order, then the next timer - is a candidate for what happens next; with
  // more than one, the harness picks (cc.choose), by default the first.
  const pending = [];
  cc.pend = (settle) => {
    pending.push(settle);
  };

  // Called by the host when no microtasks are left: settles a waiting call or
  // fires the next timer. Once the target has settled only what it left
  // behind runs: an interval is not waited for, and a chain of timers that
  // start each other is cut off. (bundle.ts runs the same rules in the V8
  // replay.)
  const MAX_LATE_TIMERS = 1000;
  let lateTimers = 0;
  cc.runTimer = function () {
    const settled = !!cc.current && cc.current.status !== "pending";
    let next = -1;
    for (let i = 0; i < timers.length; i++) {
      if (settled && timers[i].every) continue;
      if (next < 0 || timers[i].at < timers[next].at || (timers[i].at === timers[next].at && timers[i].id < timers[next].id)) next = i;
    }
    if (next >= 0 && settled && lateTimers >= MAX_LATE_TIMERS) next = -1;
    const n = pending.length + (next >= 0 ? 1 : 0);
    if (n === 0) return false;
    let pick = 0;
    if (n > 1 && typeof cc.choose === "function") pick = Math.min(Math.max(cc.choose(n) | 0, 0), n - 1);
    if (pick < pending.length) {
      const settle = pending.splice(pick, 1)[0];
      settle();
      return true;
    }
    if (settled) lateTimers++;
    const t = timers.splice(next, 1)[0];
    if (t.at > now) now = t.at;
    if (t.every) timers.push({ ...t, at: now + t.every });
    try {
      if (typeof t.fn === "function") t.fn(...t.args);
    } catch (e) {
      // like an uncaught exception in Node: the run fails
      const st = cc.current;
      if (st && st.status !== "throw") {
        st.status = "throw";
        st.error = describeError(e);
        st.uncaught = true;
      }
      timers.length = 0;
      pending.length = 0;
    }
    return true;
  };

  // Called by the host when a promise is still rejected and unhandled after
  // the microtasks ran: in Node that is an uncaught exception.
  cc.unhandled = function (reason) {
    const st = cc.current;
    if (st && st.status !== "throw") {
      st.status = "throw";
      st.error = describeError(reason);
      st.uncaught = true;
      st.unhandled = true;
    }
    timers.length = 0;
    pending.length = 0;
  };

  // ---- globals QuickJS lacks -----------------------------------------------
  if (typeof globalThis.TextEncoder !== "function") {
    globalThis.TextEncoder = class TextEncoder {
      get encoding() { return "utf-8"; }
      encode(str = "") {
        const s = unescape(encodeURIComponent(String(str)));
        const out = new Uint8Array(s.length);
        for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
        return out;
      }
    };
  }
  if (typeof globalThis.TextDecoder !== "function") {
    globalThis.TextDecoder = class TextDecoder {
      get encoding() { return "utf-8"; }
      decode(buf) {
        if (!buf) return "";
        const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf.buffer ?? buf);
        let s = "";
        for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
        try { return decodeURIComponent(escape(s)); } catch (_) { return s; }
      }
    };
  }
  if (typeof globalThis.structuredClone !== "function") {
    globalThis.structuredClone = function structuredClone(v) {
      const seen = new Map();
      const clone = (x) => {
        if (x === null || typeof x !== "object") return x;
        if (seen.has(x)) return seen.get(x);
        let out;
        if (Array.isArray(x)) { out = []; seen.set(x, out); x.forEach((e, i) => (out[i] = clone(e))); }
        else if (x instanceof Map) { out = new Map(); seen.set(x, out); x.forEach((e, k) => out.set(clone(k), clone(e))); }
        else if (x instanceof Set) { out = new Set(); seen.set(x, out); x.forEach((e) => out.add(clone(e))); }
        else if (x instanceof Date) out = new Date(x.getTime());
        else if (typeof x === "function") throw new Error("structuredClone: functions cannot be cloned");
        else { out = {}; seen.set(x, out); for (const k of Object.keys(x)) out[k] = clone(x[k]); }
        return out;
      };
      return clone(v);
    };
  }

  // AbortController and AbortSignal, as much as Node has of them: abort() with
  // a reason, events, throwIfAborted, abort(), timeout() on virtual time and
  // any(). (The V8 replay has the real ones, with timeout() patched to match.)
  if (typeof globalThis.AbortController !== "function") {
    const SECRET = {};
    const handlers = new WeakMap();
    const fire = (signal, reason) => {
      if (signal.aborted) return;
      signal.aborted = true;
      signal.reason = reason === undefined ? new DOMException("This operation was aborted", "AbortError") : reason;
      const event = { type: "abort", target: signal, currentTarget: signal };
      if (typeof signal.onabort === "function") signal.onabort(event);
      for (const h of handlers.get(signal).slice()) {
        if (h.once) signal.removeEventListener("abort", h.fn);
        h.fn.call(signal, event);
      }
    };
    class AbortSignal {
      constructor(key) {
        if (key !== SECRET) throw new TypeError("Illegal constructor");
        this.aborted = false;
        this.reason = undefined;
        this.onabort = null;
        handlers.set(this, []);
      }
      addEventListener(type, fn, options) {
        if (type !== "abort" || typeof fn !== "function") return;
        const list = handlers.get(this);
        if (!list.some((h) => h.fn === fn)) list.push({ fn, once: !!(options && typeof options === "object" && options.once) });
      }
      removeEventListener(type, fn) {
        const list = handlers.get(this);
        const i = list.findIndex((h) => h.fn === fn);
        if (type === "abort" && i >= 0) list.splice(i, 1);
      }
      throwIfAborted() {
        if (this.aborted) throw this.reason;
      }
      get [Symbol.toStringTag]() {
        return "AbortSignal";
      }
      static abort(reason) {
        const signal = new AbortSignal(SECRET);
        fire(signal, reason);
        return signal;
      }
      static timeout(ms) {
        const signal = new AbortSignal(SECRET);
        globalThis.setTimeout(() => fire(signal, new DOMException("The operation was aborted due to timeout", "TimeoutError")), ms);
        return signal;
      }
      static any(signals) {
        const signal = new AbortSignal(SECRET);
        for (const s of signals) {
          if (s.aborted) {
            fire(signal, s.reason);
            break;
          }
          s.addEventListener("abort", () => fire(signal, s.reason), { once: true });
        }
        return signal;
      }
    }
    class AbortController {
      constructor() {
        this.signal = new AbortSignal(SECRET);
      }
      abort(reason) {
        fire(this.signal, reason);
      }
      get [Symbol.toStringTag]() {
        return "AbortController";
      }
    }
    globalThis.AbortSignal = AbortSignal;
    globalThis.AbortController = AbortController;
  }

  // A generator a target returns has not run: its values are what it makes, so
  // they are drawn (up to MAX_DRAINED, then return() runs its finally blocks)
  // and the run's value is the list. bundle.ts does the same in the V8 replay.
  const MAX_DRAINED = 100;
  const isGenerator = (r) => {
    if (r === null || typeof r !== "object") return false;
    const tag = Object.prototype.toString.call(r);
    return tag === "[object Generator]" || tag === "[object AsyncGenerator]";
  };
  const drain = async (g) => {
    const out = [];
    while (out.length < MAX_DRAINED) {
      const x = await g.next();
      if (x.done) return out;
      out.push(x.value);
    }
    await g.return();
    return out;
  };

  // Called by ccrun in the forked child. Returns a state object; if the
  // target returned a promise, ccrun drains the job queue until it settles.
  cc.start = function (inputJson) {
    const st = { status: "pending" };
    cc.current = st;
    if (typeof cc.entry !== "function") {
      st.status = "error";
      st.error = { name: "HarnessError", message: "__cc.entry is not a function" };
      return st;
    }
    const input = JSON.parse(inputJson);
    let r;
    try {
      r = cc.entry(input);
    } catch (e) {
      st.status = "throw";
      st.error = describeError(e);
      return st;
    }
    if (isGenerator(r)) r = drain(r);
    if (r !== null && (typeof r === "object" || typeof r === "function") &&
        typeof r.then === "function") {
      r.then(
        (v) => { if (st.status === "pending") { st.status = "return"; st.value = encode(v); } },
        (e) => { if (st.status === "pending") { st.status = "throw"; st.error = describeError(e); } },
      );
    } else {
      st.status = "return";
      st.value = encode(r);
    }
    return st;
  };

  cc.finish = function (st) {
    if (st.status === "pending") st.status = "hang"; // promise never settled
    st.logs = logs;
    if (Object.keys(notes).length) st.notes = notes;
    return JSON.stringify(st);
  };
})();
