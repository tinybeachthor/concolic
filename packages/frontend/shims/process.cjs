// `process` for bundles. In the engine it is a stand-in; in V8 replay it wraps
// the real process. Either way `process.env` is a symbolic input: each key
// read is an optional string (absent = unset), recorded in key order.
"use strict";
const real = typeof globalThis.process === "object" && globalThis.process !== null ? globalThis.process : undefined;

class ProcessExit extends Error {
  constructor(code) {
    super(`process.exit(${code === undefined ? "" : code}) called`);
    this.name = "ProcessExit";
    this.code = code;
  }
}

const memo = new Map();
function envGet(key) {
  if (memo.has(key)) return memo.get(key);
  const v = typeof globalThis.__ccMock === "function" ? globalThis.__ccMock("env") : undefined;
  if (typeof globalThis.__ccNote === "function") globalThis.__ccNote("env", key);
  memo.set(key, v);
  return v;
}
const env = new Proxy(
  {},
  {
    get(_t, key) {
      return typeof key === "string" ? envGet(key) : undefined;
    },
    has(_t, key) {
      return typeof key === "string" && envGet(key) !== undefined;
    },
    set(_t, key, value) {
      memo.set(key, value === undefined ? undefined : String(value));
      return true;
    },
    deleteProperty(_t, key) {
      memo.set(key, undefined);
      return true;
    },
    ownKeys() {
      return [...memo].filter(([, v]) => v !== undefined).map(([k]) => k);
    },
    getOwnPropertyDescriptor(_t, key) {
      const v = typeof key === "string" ? envGet(key) : undefined;
      return v === undefined ? undefined : { value: v, writable: true, enumerable: true, configurable: true };
    },
  },
);

function exit(code) {
  throw new ProcessExit(code);
}

let proc;
if (real) {
  proc = new Proxy(real, {
    get(t, k) {
      if (k === "env") return env;
      if (k === "exit") return exit;
      const v = Reflect.get(t, k);
      return typeof v === "function" ? v.bind(t) : v;
    },
  });
} else {
  const start = 0;
  const noop = () => proc;
  proc = {
    env,
    exit,
    argv: ["node", "/app/index.js"],
    execArgv: [],
    platform: "linux",
    arch: "x64",
    version: "v24.0.0",
    versions: { node: "24.0.0" },
    pid: 1,
    ppid: 0,
    title: "node",
    exitCode: undefined,
    cwd: () => "/",
    chdir: () => {},
    umask: () => 0o22,
    uptime: () => (Date.now() - start) / 1000,
    hrtime: Object.assign((prev) => {
      const ms = Date.now();
      const t = [Math.floor(ms / 1000), (ms % 1000) * 1e6];
      return prev ? [t[0] - prev[0], t[1] - prev[1]] : t;
    }, { bigint: () => BigInt(Date.now()) * 1000000n }),
    memoryUsage: () => ({ rss: 0, heapTotal: 0, heapUsed: 0, external: 0, arrayBuffers: 0 }),
    nextTick: (fn, ...args) => queueMicrotask(() => fn(...args)),
    emitWarning: () => {},
    on: noop, once: noop, off: noop, addListener: noop, removeListener: noop, removeAllListeners: noop,
    emit: () => false, listeners: () => [], listenerCount: () => 0,
    stdout: { write: (s) => (console.log(String(s).replace(/\n$/, "")), true), isTTY: false },
    stderr: { write: (s) => (console.error(String(s).replace(/\n$/, "")), true), isTTY: false },
    stdin: { isTTY: false },
  };
}
module.exports = proc;
module.exports.ProcessExit = ProcessExit;
