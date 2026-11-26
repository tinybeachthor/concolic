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
      const s = JSON.stringify(v, (_k, x) => {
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

  const cc = { entry: undefined, logs };
  globalThis.__cc = cc;

  // Called by ccrun in the forked child. Returns a state object; if the
  // target returned a promise, ccrun drains the job queue until it settles.
  cc.start = function (inputJson) {
    const st = { status: "pending" };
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
    if (r !== null && (typeof r === "object" || typeof r === "function") &&
        typeof r.then === "function") {
      r.then(
        (v) => { st.status = "return"; st.value = encode(v); },
        (e) => { st.status = "throw"; st.error = describeError(e); },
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
    return JSON.stringify(st);
  };
})();
