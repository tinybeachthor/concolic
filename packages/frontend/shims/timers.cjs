"use strict";
// The engine's prelude provides virtual timers as globals (and the V8 replay
// replaces Node's the same way).
module.exports = {
  setTimeout: (...a) => globalThis.setTimeout(...a),
  clearTimeout: (...a) => globalThis.clearTimeout(...a),
  setInterval: (...a) => globalThis.setInterval(...a),
  clearInterval: (...a) => globalThis.clearInterval(...a),
  setImmediate: (...a) => globalThis.setImmediate(...a),
  clearImmediate: (...a) => globalThis.clearImmediate(...a),
};

function abortError(signal) {
  const e = new Error("The operation was aborted");
  e.name = "AbortError";
  e.code = "ABORT_ERR";
  if (signal && signal.reason !== undefined) e.cause = signal.reason;
  return e;
}

// timers/promises: a wait that a signal can end
function wait(setter, clear, ms, value, options) {
  const signal = options && options.signal;
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) return reject(abortError(signal));
    const onAbort = () => {
      clear(id);
      reject(abortError(signal));
    };
    const id = setter(() => {
      if (signal) signal.removeEventListener("abort", onAbort);
      resolve(value);
    }, ms);
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
  });
}

module.exports.promises = {
  setTimeout: (ms, value, options) => wait((f, t) => globalThis.setTimeout(f, t), (id) => globalThis.clearTimeout(id), ms, value, options),
  setImmediate: (value, options) => wait((f) => globalThis.setImmediate(f), (id) => globalThis.clearImmediate(id), 0, value, options),
  // an async iterator that yields `value` every `ms`, until the signal aborts
  async *setInterval(ms, value, options) {
    for (;;) {
      await module.exports.promises.setTimeout(ms, undefined, options);
      yield value;
    }
  },
};
