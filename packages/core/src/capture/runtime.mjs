// Runs inside test processes: records the calls tests make to the targets.
// Plain JavaScript with no imports, so Vite and Node can both load it.
// Settings come from CONCOLIC_CAPTURE: { dir, maxCalls }.
const settings = JSON.parse(process.env.CONCOLIC_CAPTURE ?? "{}");
const fs = process.getBuiltinModule("node:fs");
const path = process.getBuiltinModule("node:path");
const { pathToFileURL } = process.getBuiltinModule("node:url");
const { isPromise } = process.getBuiltinModule("node:util").types;
const { threadId } = process.getBuiltinModule("node:worker_threads");

const MAX_BYTES = 64 * 1024;
const MAX_VALUES = 20_000;

export function write(record) {
  if (!settings.dir) return;
  fs.appendFileSync(path.join(settings.dir, `calls-${process.pid}-${threadId}.jsonl`), JSON.stringify(record) + "\n");
}

class Unrepresentable extends Error {}

/** a run input's JSON form of `value`, or throws why there is none */
function encode(value, at, seen, budget) {
  const no = (what) => {
    throw new Unrepresentable(`${at}: ${what}`);
  };
  if (--budget.left < 0) no("too large");
  switch (typeof value) {
    case "undefined":
      return { $undefined: true };
    case "boolean":
    case "string":
      return value;
    case "number":
      if (!Number.isFinite(value) || Object.is(value, -0)) no(Object.is(value, -0) ? "-0" : String(value));
      return value;
    case "object":
      break;
    default:
      no(`a ${typeof value}`);
  }
  if (value === null) return null;
  if (seen.has(value)) no("a cycle");
  seen.add(value);
  let out;
  // by tag, so that those of another realm (jsdom, vm) count
  const tag = Object.prototype.toString.call(value);
  const plainClass = (name) => Object.getPrototypeOf(value)?.constructor?.name === name;
  if (tag === "[object Date]" && plainClass("Date")) {
    const time = Date.prototype.getTime.call(value);
    out = { $date: Number.isNaN(time) ? null : time };
  } else if (tag === "[object Map]" && plainClass("Map")) {
    out = { $map: [] };
    for (const [k, v] of Map.prototype.entries.call(value)) {
      const i = out.$map.length;
      out.$map.push([encode(k, `${at} key ${i}`, seen, budget), encode(v, `${at} value ${i}`, seen, budget)]);
    }
  } else if (tag === "[object Set]" && plainClass("Set")) {
    out = { $set: [] };
    for (const v of Set.prototype.values.call(value)) out.$set.push(encode(v, `${at}[${out.$set.length}]`, seen, budget));
  } else if (Array.isArray(value)) {
    out = [];
    for (let i = 0; i < value.length; i++) out.push(encode(value[i], `${at}[${i}]`, seen, budget));
  } else {
    // a plain object, of this realm or another (jsdom, vm)
    const proto = Object.getPrototypeOf(value);
    if (proto !== null && Object.getPrototypeOf(proto) !== null) no(`a ${value.constructor?.name || "class instance"}`);
    out = {};
    for (const key of Object.keys(value)) {
      if (key === "__proto__") continue;
      const d = Object.getOwnPropertyDescriptor(value, key);
      if (d.get || d.set) no(`.${key} is an accessor`);
      out[key] = encode(d.value, `${at}.${key}`, seen, budget);
    }
  }
  seen.delete(value);
  return out;
}

function snapshot(args) {
  try {
    const budget = { left: MAX_VALUES };
    const encoded = args.map((a, i) => encode(a, `argument ${i + 1}`, new Set(), budget));
    if (JSON.stringify(encoded).length > MAX_BYTES) return { why: "arguments over 64 KB" };
    return { args: encoded };
  } catch (e) {
    return { why: e instanceof Unrepresentable ? e.message : `reading the arguments threw ${e}` };
  }
}

function thrown(e) {
  const error = e instanceof Error || Object.prototype.toString.call(e) === "[object Error]";
  let message;
  try {
    message = String(error ? e.message : e).slice(0, 500);
  } catch {
    message = "";
  }
  return { status: "throw", name: error ? String(e.name) : typeof e, message };
}

const counts = new Map();

/**
 * `fn` with its calls recorded for target `id`. `context()` says which test
 * runs: { test: id or null, file: test file }.
 */
export function wrap(fn, id, context) {
  if (typeof fn !== "function") return fn;
  const apply = (target, self, args) => {
    const n = counts.get(id) ?? 0;
    const info = n < (settings.maxCalls ?? 2000) ? context() : undefined;
    if (!info?.file) return Reflect.apply(target, self, args);
    counts.set(id, n + 1);
    // before the call, which may change them
    const taken = snapshot(args);
    // made by the test file itself, not by code between it and the target
    const trace = {};
    Error.captureStackTrace(trace, apply);
    const caller = String(trace.stack).split("\n")[1] ?? "";
    const direct = caller.includes(info.file) || caller.includes(pathToFileURL(info.file).href);
    const done = (outcome) => write({ type: "call", target: id, test: info.test, file: info.file, direct, outcome, ...taken });
    let result;
    try {
      result = Reflect.apply(target, self, args);
    } catch (e) {
      done(thrown(e));
      throw e;
    }
    if (isPromise(result)) result.then(() => done({ status: "return" }), (e) => done(thrown(e)));
    else done({ status: "return" });
    return result;
  };
  return new Proxy(fn, { apply });
}
