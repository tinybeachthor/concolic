// Bundles a TypeScript target function plus a harness into one script that
// ccrun can load. The harness installs __cc.entry, which receives the run
// input ({ args: [...] }), wraps schema-typed arguments as symbolic values,
// and calls the target.
import { build, type Plugin } from "esbuild";
import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { builtinModules } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { MAX_SCHEDULE_CHOICES, type MockSchema, type TargetSchema } from "./schema.ts";

export interface Target {
  /** path to the .ts/.js file containing the function */
  file: string;
  /** exported function name ("default" for a default export) */
  exportName: string;
}

export interface BundleResult {
  bundlePath: string;
  mapPath: string;
}

/**
 * A second version of the target, to run beside it: the same function in a
 * copy of the project at another revision (see packages/core/src/base.ts).
 */
export interface BundleAgainst {
  /** the target's file in the copy */
  baseFile: string;
  /** the project the target's file belongs to, and its copy */
  headRoot: string;
  baseRoot: string;
}

export interface BundleOptions {
  /** directory for build output; defaults to <cwd>/.concolic/build */
  outDir?: string;
  /** when given, arguments of supported types become symbolic inputs */
  schema?: TargetSchema;
  /**
   * Call the other version of the target on the same inputs and fail with
   * BehaviorChange where the results differ. Needs a schema.
   */
  against?: BundleAgainst;
  /** calls of async mocks settle in an order the input chooses (needs a schema) */
  interleave?: boolean;
}

/** the copy's counterpart of a file of the project */
export function baseOf(a: Pick<BundleAgainst, "headRoot" | "baseRoot">, file: string): string {
  return path.join(a.baseRoot, path.relative(a.headRoot, file));
}

// both harnesses take what a value is from the controller's own definitions
const VALUES = fileURLToPath(new URL("./values.ts", import.meta.url));
const VALUES_IMPORT = `import { altIndex as __altOf, defaultValue as __dflt, isAbsent as __isAbsent, isStepped as __isStepped, isUndefinedMarker as __isU, markerOf as __marker } from ${JSON.stringify(VALUES)};`;

// the comparison of two versions' results is code of the controller's too
const COMPARE = fileURLToPath(new URL("./compare.ts", import.meta.url));
const COMPARE_IMPORT = `import { difference as __difference, sameError as __sameError } from ${JSON.stringify(COMPARE)};`;

// Shared by both harnesses. What a mocked call does when the input says it
// fails (see failsMock): it rejects (async) or throws, with an error of its
// own made at the call. And the number of scheduling choices a run reads from
// its input (mock.$order#c); after that, whatever waits goes first-come.
const MOCK_RUNTIME = `
class __MockFailure extends Error {
  constructor(name) {
    super("concolic: " + name + "() failed");
    this.name = "MockFailure";
  }
}
const __mockFails = (name, async) => {
  const e = new __MockFailure(name);
  if (async) return Promise.reject(e);
  throw e;
};
// a call whose result arrives later: another call may arrive first (see
// completion order in the README)
const __MAX_CHOICES = ${MAX_SCHEDULE_CHOICES};
let __choices = 0;`;

// Walks a schema at run time and wraps every leaf as a symbolic input named
// by its path: arg0, arg0.user.name, arg0.items[1], arg0.items.length,
// arg0.note$present. Kept in sync with packages/core/src/inputs.ts.
const SYMBOLIZER = `
// a value outside the schema, passed through as it is
const __raw = (v) => {
  if (__isU(v)) return undefined;
  if (Array.isArray(v)) return v.map(__raw);
  if (v === null || typeof v !== "object") return v;
  const marker = __marker(v);
  if (marker === "$date") return new Date(v.$date ?? NaN);
  if (marker === "$map") return new Map(v.$map.map(__raw));
  if (marker === "$set") return new Set(v.$set.map(__raw));
  const o = {};
  for (const k of Object.keys(v)) if (k !== "__proto__") o[k] = __raw(v[k]);
  return o;
};
// an array input too short for its type is made of defaults
const __elements = (node, v) => (Array.isArray(v) ? v : __dflt(node));
// the contents of a $map or $set input
const __items = (node, v) => v !== null && typeof v === "object" && Array.isArray(v["$" + node.kind]) ? v["$" + node.kind] : [];
// inputs the controller runs concrete (not traced): variable names, or all
let __concrete = null;
const __ALL = { has: () => true };
const __concreteOf = (c) => c === true ? __ALL : c ? new Set(c) : null;
const __c = (name) => __concrete !== null && __concrete.has(name);
// a Promise or async iterable parameter: the value of the node, wrapped
// a function parameter: calls return the next values of its mock
const __callback = (node) => node.returns ? () => globalThis.__ccMock(node.name) : node.async ? () => Promise.resolve() : () => undefined;
const __wrapped = (node, r) => node.wrap === "promise" ? (__failed(node) ? Promise.reject(new __MockFailure(node.pf)) : Promise.resolve(r)) : node.wrap === "asyncIterable" ? (async function* () { for (const x of r) yield x; })() : r;
function __sym(node, path, v) {
  const r = __symNode(node, path, v);
  return node.wrap ? __wrapped(node, r) : r;
}
function __symNode(node, path, v) {
  switch (node.kind) {
    case "number": { const x = typeof v === "number" ? v : node.example ?? 0; return __c(path) ? x : __cc.symNumber(path, x); }
    case "boolean": return __c(path) ? !!v : __cc.symBool(path, !!v);
    case "string": { const x = typeof v === "string" ? v : node.example ?? ""; return __c(path) ? x : __cc.symString(path, x); }
    case "object": {
      const src = v !== null && typeof v === "object" ? v : {};
      const o = {};
      if (node.open) {
        for (const k of Object.keys(src)) {
          if (k === "__proto__") continue;
          const f = node.fields.find((x) => x.name === k);
          o[k] = f ? __sym(f.node, path + "." + k, src[k]) : __raw(src[k]);
        }
        return o;
      }
      // a field that differs between variants is named under its variant
      for (const f of node.fields) o[f.name] = __sym(f.node, (f.own === undefined ? path : path + "$" + f.own) + "." + f.name, src[f.name]);
      return o;
    }
    case "array": {
      const xs = __elements(node, v).map((e, i) => __sym(node.element, path + "[" + i + "]", e));
      return __c(path + ".length") ? xs : __cc.symArray(path + ".length", xs);
    }
    case "tuple": {
      const src = Array.isArray(v) ? v : [];
      return node.elements.map((e, i) => __sym(e, path + "[" + i + "]", src[i]));
    }
    case "null": return null;
    case "date": {
      const time = __marker(v) === "$date" ? v.$date : __dflt(node).$date;
      const valid = __c(path + "$valid") ? time !== null : __cc.symBool(path + "$valid", time !== null);
      // a branch of the harness: an Invalid Date is tried
      if (!valid) return new Date(NaN);
      const ms = time ?? __dflt(node).$date;
      return new Date(__c(path + "$time") ? ms : __cc.symNumber(path + "$time", ms));
    }
    case "map":
    case "set": {
      const set = node.kind === "set";
      const entries = __items(node, v).map((e, i) => set
        ? __sym(node.element, path + "$key[" + i + "]", e)
        : [__sym(node.key, path + "$key[" + i + "]", e[0]), __sym(node.value, path + "$val[" + i + "]", e[1])]);
      // the collection's size is a symbolic variable, as an array's length is
      return __cc.symMap(set, __c(path + "$size") ? null : path + "$size", entries);
    }
    case "union": {
      const src = v !== null && typeof v === "object" ? v : {};
      const variant = node.variants.find((x) => x.tag === src[node.discriminant]) ?? node.variants[0];
      return __sym(variant.node, path, { ...src, [node.discriminant]: variant.tag });
    }
    case "alts": {
      // the alternative is an input too: branching on it lets the explorer switch types
      const k = __altOf(node, v);
      const t = __c(path + "$alt") ? (k < 0 ? 0 : k) : __cc.symNumber(path + "$alt", k < 0 ? 0 : k);
      const stepped = __isStepped(node);
      const alt = (i) => __sym(node.alts[i], stepped ? path + "$" + i : path, i === k ? v : __dflt(node.alts[i]));
      for (let i = 0; i < node.alts.length; i++) {
        if (t === i) return alt(i);
      }
      return alt(0);
    }
    case "callback": return __callback(node);
    case "optional":
      if (__isAbsent(node, v)) {
        return __c(path + "$present") ? (node.absent === "null" ? null : undefined) : __cc.symAbsent(path + "$present", node.absent === "null");
      }
      return __c(path + "$present") ? __sym(node.inner, path, v) : __cc.symPresent(path + "$present", __sym(node.inner, path, v));
    default:
      return __raw(v);
  }
}
`;

// The entry of a harness running two versions: both are called with the same
// inputs, built twice because either may change what it is given, and the
// results are compared with ordinary code, so that where they differ is a
// branch the solver can take. A difference fails the run with BehaviorChange;
// it is thrown from here, not from compare.ts, so that findings are told apart
// by what differs and not lumped together by where the comparison is written.
const COMPARISON = `
const __errName = (e) => (e instanceof Error ? e.name : typeof e);
const __change = (what) => { throw Object.assign(new Error(what), { name: "BehaviorChange" }); };
const __thenable = (x) => x !== null && typeof x === "object" && typeof x.then === "function";
const __settle = (fn) => {
  try {
    const r = fn();
    return __thenable(r) || (typeof r === "function" && typeof r.then === "function") ? r.then((ok) => ({ ok }), (err) => ({ err })) : { ok: r };
  } catch (err) {
    return { err };
  }
};
// reading files or the environment gives each version other inputs than the
// other (they are numbered in the order of the reads): nothing to compare
const __compare = (h, b) => {
  if (__read) return __ccNote("compare", "read");
  if ("err" in h || "err" in b) {
    if ("err" in h && "err" in b) {
      if (!__sameError(h.err, b.err)) __change("throws " + __errName(h.err) + " where the base throws " + __errName(b.err));
      return;
    }
    if ("err" in h) __change("throws " + __errName(h.err) + " where the base returns");
    __change("returns where the base throws " + __errName(b.err));
  }
  const d = __difference(h.ok, b.ok);
  if (d !== undefined) __change(d);
};
__cc.entry = (input) => {
  // one set of variables for both versions' arguments and mocked calls
  __cc.symReuse(true);
  const hargs = __argsFor(f, input);
  const bargs = __argsFor(fb, input);
  const head = __settle(() => f(...hargs));
  const rest = (h) => {
    __cc.resetEnv();
    __choices = 0;
    for (const k of Object.keys(__mockCalls)) delete __mockCalls[k];
    const base = __settle(() => fb(...bargs));
    return __thenable(base) ? base.then((b) => __compare(h, b)) : __compare(h, base);
  };
  return __thenable(head) ? head.then(rest) : rest(head);
};`;

function harnessSource(absFile: string, exportName: string, schema?: TargetSchema, interleave = false, against?: BundleAgainst): string {
  const lines = [
    `import * as m from ${JSON.stringify(absFile)};`,
    `const f = m[${JSON.stringify(exportName)}];`,
    `if (typeof f !== "function") throw new Error(${JSON.stringify(
      `export ${exportName} of ${absFile} is not a function`,
    )});`,
  ];
  if (against && schema) {
    lines.push(
      `import * as mb from ${JSON.stringify(against.baseFile)};`,
      `const fb = mb[${JSON.stringify(exportName)}];`,
      `if (typeof fb !== "function") throw new Error(${JSON.stringify(`export ${exportName} of ${against.baseFile} is not a function`)});`,
      COMPARE_IMPORT,
    );
  }
  if (schema) {
    lines.unshift(VALUES_IMPORT);
    const params = schema.params.map((p) => ({ varName: p.varName, node: p.node, rest: p.rest }));
    const mocks = Object.fromEntries(
      (schema.mocks ?? []).map((m) => [m.exportName, { node: m.returns, async: m.async, ...(m.builtin ? { builtin: true } : {}) }]),
    );
    lines.push(SYMBOLIZER);
    lines.push(`const __params = ${JSON.stringify(params)};`);
    // each call k of a mocked function returns symbolic input mock.<name>#k
    lines.push(`const __mocks = ${JSON.stringify(mocks)};`);
    lines.push(`let __mockInput = {};`);
    lines.push(`const __mockCalls = {};`);
    // a version of the target read a file or an environment variable
    lines.push(`let __read = false;`);
    // building inputs is not the target's doing: its branches stay out of
    // coverage and the run's shape (and a resumed run takes other ones here
    // than a fresh run)
    lines.push(`const __quiet = (make) => { __cc.symCover(false); const v = make(); __cc.symCover(true); return v; };`);
    lines.push(MOCK_RUNTIME);
    // an async mock's call settles when the microtasks run out, in an order
    // the run's input chooses (mock.$order#c), see host/prelude.js
    lines.push(`const __interleave = ${JSON.stringify(interleave)};
__cc.choose = (n) => {
  if (__choices >= __MAX_CHOICES) return 0;
  const c = __choices++;
  return __quiet(() => {
    const src = __cc.resumeInput ? (__cc.resumeInput.mocks ?? {}) : __mockInput;
    if (__cc.resumeInput) __concrete = __concreteOf(__cc.resumeInput.concrete);
    const j = __sym({ kind: "number" }, "mock.$order#" + c, (src["$order"] ?? [])[c]);
    for (let i = 0; i < n - 1; i++) if (j === i) return i;
    return n - 1;
  });
};`);
    // whether a promise parameter rejects is input mock.<pf>$fails#0 (asyncFailures);
    // read within the harness's quiet part, like a mocked call's
    lines.push(`const __failed = (node) => {
  const f = node.pf && __mocks[node.pf + "$fails"];
  if (!f) return false;
  const src = __cc.resumeInput ? (__cc.resumeInput.mocks ?? {}) : __mockInput;
  if (__cc.resumeInput) __concrete = __concreteOf(__cc.resumeInput.concrete);
  return __sym(f.node, "mock." + node.pf + "$fails#0", (src[node.pf + "$fails"] ?? [])[0]) ? true : false;
};`);
    lines.push(`globalThis.__ccMock = (name) => {
  const m = __mocks[name];
  if (m.builtin) __read = true;
  // the branch on whether the call fails is the harness's too: out of coverage
  const out = __quiet(() => {
    const k = __mockCalls[name] = (__mockCalls[name] ?? 0) + 1;
    // a resumed run gets the new input here (see sym_resume in the engine)
    const src = __cc.resumeInput ? (__cc.resumeInput.mocks ?? {}) : __mockInput;
    if (__cc.resumeInput) __concrete = __concreteOf(__cc.resumeInput.concrete);
    const v = __sym(m.node, "mock." + name + "#" + (k - 1), (src[name] ?? [])[k - 1]);
    const f = __mocks[name + "$fails"];
    const fails = f ? __sym(f.node, "mock." + name + "$fails#" + (k - 1), (src[name + "$fails"] ?? [])[k - 1]) : false;
    return { v, failed: fails ? true : false, k };
  });
  if (__interleave && m.async) {
    // decided now, delivered later; a failure's stack is the call's
    const error = out.failed ? new __MockFailure(name) : undefined;
    return new Promise((resolve, reject) => __cc.pend(() => {
      __ccNote("order", name + "#" + (out.k - 1));
      if (error) reject(error);
      else resolve(out.v);
    }));
  }
  if (out.failed) return __mockFails(name, m.async);
  return m.async ? Promise.resolve(out.v) : out.v;
};`);
    // a rest parameter's elements are passed one by one; the function's own
    // rest array then takes the symbolic length (see symRest)
    lines.push(`const __spread = (fn, p, v) => {
  if (p.node.kind !== "array") {
    const x = __sym(p.node, p.varName, v);
    return Array.isArray(x) ? x : [];
  }
  const xs = __elements(p.node, v).map((e, i) => __sym(p.node.element, p.varName + "[" + i + "]", e));
  const length = p.varName + ".length";
  if (!__c(length)) __cc.symRest(fn, __cc.symArray(length, xs.slice()));
  return xs;
};`);
    // what the target is called with: its arguments, a rest parameter's one by one
    lines.push(`const __argsFor = (fn, input) => __quiet(() => {
  __mockInput = input.mocks ?? {};
  __concrete = __concreteOf(input.concrete);
  const args = [];
  for (let i = 0; i < __params.length; i++) {
    const p = __params[i];
    if (p.rest) return [...args, ...__spread(fn, p, input.args[i])];
    args[i] = __sym(p.node, p.varName, input.args[i]);
  }
  return args;
});`);
    if (against) lines.push(COMPARISON);
    else lines.push(`__cc.entry = (input) => f(...__argsFor(f, input));`);
  } else {
    lines.push(`__cc.entry = (input) => f(...input.args.map((v) => (v !== null && typeof v === "object" && v.$undefined === true ? undefined : v)));`);
  }
  return lines.join("\n");
}

export async function bundleTarget(target: Target, opts: BundleOptions = {}): Promise<BundleResult> {
  const absFile = path.resolve(target.file);
  const outDir = path.resolve(opts.outDir ?? path.join(process.cwd(), ".concolic", "build"));
  await mkdir(outDir, { recursive: true });
  const against = opts.schema ? opts.against : undefined;
  const harness = harnessSource(absFile, target.exportName, opts.schema, opts.interleave, against);
  const key = createHash("sha256").update(absFile + "#" + target.exportName + "#" + harness).digest("hex").slice(0, 12);
  const bundlePath = path.join(outDir, `${path.basename(absFile).replace(/\.[^.]+$/, "")}.${key}.js`);

  const result = await build({
    plugins: [nodeBuiltinsPlugin("engine"), ...(against ? [basePlugin(against)] : []), mockPlugin(userMocks(opts.schema), against)],
    inject: [path.join(SHIMS_DIR, "globals.mjs")],
    stdin: {
      contents: harness,
      resolveDir: path.dirname(absFile),
      sourcefile: "<harness>",
      loader: "js",
    },
    bundle: true,
    format: "iife",
    // zod would compile parsers with new Function, whose branches have no
    // source position; its interpreting parser behaves the same
    banner: { js: "globalThis.__zod_globalConfig ??= { jitless: true };" },
    platform: "neutral",
    mainFields: ["module", "main"],
    target: "es2023",
    sourcemap: true,
    outfile: bundlePath,
    write: false,
    logLevel: "silent",
  });
  await writeOutputs(result.outputFiles);
  return { bundlePath, mapPath: bundlePath + ".map" };
}

// write-then-rename: concurrent sessions on the same target share these
// paths and must never see a half-written file
async function writeOutputs(files: { path: string; contents: Uint8Array }[]): Promise<void> {
  for (const f of files) {
    const tmp = `${f.path}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
    await writeFile(tmp, f.contents);
    await rename(tmp, f.path);
  }
}

function userMocks(schema?: TargetSchema): MockSchema[] {
  return (schema?.mocks ?? []).filter((m) => !m.builtin);
}

// ---- Node built-ins ---------------------------------------------------------

export const SHIMS_DIR = fileURLToPath(new URL("../shims/", import.meta.url));

/** built-ins with a shim in the engine; the rest load as "not available" stubs */
const ENGINE_SHIMS: Record<string, string> = {
  fs: "fs.cjs",
  "fs/promises": "fs-promises.cjs",
  path: "path.cjs",
  "path/posix": "path.cjs",
  buffer: "buffer.cjs",
  events: "events.cjs",
  util: "util.cjs",
  assert: "assert.cjs",
  "assert/strict": "assert.cjs",
  process: "process.cjs",
  os: "os.cjs",
  timers: "timers.cjs",
  "timers/promises": "timers-promises.cjs",
  url: "url.cjs",
};

/** the built-ins an engine bundle can use */
export const ENGINE_SHIM_NAMES: readonly string[] = Object.keys(ENGINE_SHIMS);

/** in V8 replay only the symbolic sources are shimmed */
const REPLAY_SHIMS: Record<string, string> = {
  fs: "fs.cjs",
  "fs/promises": "fs-promises.cjs",
  process: "process.cjs",
  // virtual time: these call the replay runtime's setTimeout, not Node's
  timers: "timers.cjs",
  "timers/promises": "timers-promises.cjs",
};

const BUILTINS = new Set(builtinModules.map((m) => m.replace(/^node:/, "")));

/**
 * ES module standing in for a built-in the engine lacks. It has the real
 * module's export names (read from this Node process), so imports bundle;
 * using any of them throws "concolic: node:<name> is not available".
 */
async function unavailableModule(name: string): Promise<string> {
  let names: string[] = [];
  try {
    names = Object.keys(await import(`node:${name}`)).filter((k) => /^[A-Za-z_$][\w$]*$/.test(k) && k !== "default");
  } catch {
    // not importable here: only the default export
  }
  const lines = [
    `const __u = (what) => {
  const fail = () => { throw new Error("concolic: node:${name} is not available in the engine (" + what + ")"); };
  return new Proxy(function () {}, {
    get(_t, k) { if (k === "then" || typeof k === "symbol") return undefined; fail(); },
    apply: fail,
    construct: fail,
  });
};`,
    `export default __u("default");`,
    ...names.map((k) => `export const ${k} = __u(${JSON.stringify(k)});`),
  ];
  return lines.join("\n");
}

function nodeBuiltinsPlugin(mode: "engine" | "replay"): Plugin {
  const shims = mode === "engine" ? ENGINE_SHIMS : REPLAY_SHIMS;
  return {
    name: "concolic-node-builtins",
    setup(b) {
      b.onResolve({ filter: /^(node:)?[a-z_][a-z0-9_/]*$/ }, (args) => {
        const name = args.path.replace(/^node:/, "");
        if (!BUILTINS.has(name)) return undefined;
        const shim = shims[name];
        if (shim) return { path: path.join(SHIMS_DIR, shim) };
        if (mode === "replay") return { path: `node:${name}`, external: true };
        return { path: name, namespace: "concolic-unavailable" };
      });
      b.onLoad({ filter: /.*/, namespace: "concolic-unavailable" }, async (args) => ({
        contents: await unavailableModule(args.path),
        loader: "js",
      }));
    },
  };
}

// ---- V8 replay bundle ---------------------------------------------------------

// Concrete counterpart of the symbolizer: the value the engine harness would
// give each input slot (defaults included), plus the engine's deterministic
// environment (virtual clock, seeded Math.random, virtual timers).
const REPLAY_RUNTIME = `
// a value outside the schema, passed through as it is
const __raw = (v) => {
  if (__isU(v)) return undefined;
  if (Array.isArray(v)) return v.map(__raw);
  if (v === null || typeof v !== "object") return v;
  const marker = __marker(v);
  if (marker === "$date") return new Date(v.$date ?? NaN);
  if (marker === "$map") return new Map(v.$map.map(__raw));
  if (marker === "$set") return new Set(v.$set.map(__raw));
  const o = {};
  for (const k of Object.keys(v)) if (k !== "__proto__") o[k] = __raw(v[k]);
  return o;
};
const __items = (node, v) => v !== null && typeof v === "object" && Array.isArray(v["$" + node.kind]) ? v["$" + node.kind] : [];
// a Promise or async iterable parameter: the value of the node, wrapped
// a function parameter: calls return the next values of its mock
const __callback = (node) => node.returns ? () => globalThis.__ccMock(node.name) : node.async ? () => Promise.resolve() : () => undefined;
const __wrapped = (node, r) => node.wrap === "promise" ? (__failed(node) ? Promise.reject(new __MockFailure(node.pf)) : Promise.resolve(r)) : node.wrap === "asyncIterable" ? (async function* () { for (const x of r) yield x; })() : r;
function __val(node, v) {
  const r = __valNode(node, v);
  return node.wrap ? __wrapped(node, r) : r;
}
function __valNode(node, v) {
  switch (node.kind) {
    case "number": return typeof v === "number" ? v : node.example ?? 0;
    case "boolean": return !!v;
    case "string": return typeof v === "string" ? v : node.example ?? "";
    case "object": {
      const src = v !== null && typeof v === "object" ? v : {};
      const o = {};
      if (node.open) {
        for (const k of Object.keys(src)) {
          if (k === "__proto__") continue;
          const f = node.fields.find((x) => x.name === k);
          o[k] = f ? __val(f.node, src[k]) : __raw(src[k]);
        }
        return o;
      }
      for (const f of node.fields) o[f.name] = __val(f.node, src[f.name]);
      return o;
    }
    case "array": return (Array.isArray(v) ? v : __dflt(node)).map((e) => __val(node.element, e));
    case "tuple": return node.elements.map((e, i) => __val(e, Array.isArray(v) ? v[i] : undefined));
    case "null": return null;
    case "date": return new Date(__marker(v) === "$date" ? v.$date ?? NaN : __dflt(node).$date);
    case "map": return new Map(__items(node, v).map((e) => [__val(node.key, e[0]), __val(node.value, e[1])]));
    case "set": return new Set(__items(node, v).map((e) => __val(node.element, e)));
    case "union": {
      const src = v !== null && typeof v === "object" ? v : {};
      const variant = node.variants.find((x) => x.tag === src[node.discriminant]) ?? node.variants[0];
      return __val(variant.node, { ...src, [node.discriminant]: variant.tag });
    }
    case "alts": {
      const k = __altOf(node, v);
      return k < 0 ? __val(node.alts[0], __dflt(node.alts[0])) : __val(node.alts[k], v);
    }
    case "callback": return __callback(node);
    case "optional":
      if (__isAbsent(node, v)) return node.absent === "null" ? null : undefined;
      return __val(node.inner, v);
    default:
      return __raw(v);
  }
}
const __realSetImmediate = globalThis.setImmediate;
let __now = Date.UTC(2026, 0, 1);
Date.now = () => __now;
let __seed = 0x9e3779b9 | 0;
Math.random = () => {
  __seed ^= __seed << 13;
  __seed ^= __seed >>> 17;
  __seed ^= __seed << 5;
  return (__seed >>> 0) / 4294967296;
};
const __timers = [];
let __timerSeq = 0;
let __outcome;
const __addTimer = (fn, ms, args, repeat) => {
  const id = ++__timerSeq;
  const delay = Math.max(0, Number(ms) | 0);
  __timers.push({ id, at: __now + delay, fn, args, every: repeat ? Math.max(1, delay) : 0 });
  return id;
};
const __clearTimer = (id) => {
  const i = __timers.findIndex((t) => t.id === id);
  if (i >= 0) __timers.splice(i, 1);
};
globalThis.setTimeout = (fn, ms, ...a) => __addTimer(fn, ms, a, false);
globalThis.setInterval = (fn, ms, ...a) => __addTimer(fn, ms, a, true);
globalThis.setImmediate = (fn, ...a) => __addTimer(fn, 0, a, false);
globalThis.clearTimeout = __clearTimer;
globalThis.clearInterval = __clearTimer;
globalThis.clearImmediate = __clearTimer;
// the engine's AbortSignal.timeout runs on virtual time: so does this one
AbortSignal.timeout = (ms) => {
  const c = new AbortController();
  globalThis.setTimeout(() => c.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError")), ms);
  return c.signal;
};
// a generator the target returns is drawn from, as in the engine (host/prelude.js)
const __MAX_DRAINED = 100;
const __isGenerator = (r) => {
  if (r === null || typeof r !== "object") return false;
  const tag = Object.prototype.toString.call(r);
  return tag === "[object Generator]" || tag === "[object AsyncGenerator]";
};
const __drain = async (g) => {
  const out = [];
  while (out.length < __MAX_DRAINED) {
    const x = await g.next();
    if (x.done) return out;
    out.push(x.value);
  }
  await g.return();
  return out;
};
const __describe = (e) => (e instanceof Error ? { name: e.name, message: e.message, stack: String(e.stack || "") } : { name: typeof e, message: String(e) });
// same rules as the engine's cc.runTimer (host/prelude.js): what waits is the
// pending mock calls in call order, then the next timer; once the target has
// settled, intervals are not waited for and the number of timers is capped
const __MAX_LATE_TIMERS = 1000;
let __lateTimers = 0;
const __pending = [];
// which of n things waiting goes first: the run's input says, as mock.$order#c
function __choose(n) {
  if (__choices >= __MAX_CHOICES) return 0;
  const v = Number((((__input.mocks ?? {})["$order"] ?? [])[__choices++]) ?? 0);
  return Number.isInteger(v) && v >= 0 && v < n - 1 ? v : n - 1;
}
function __runTimer(settled) {
  let next = -1;
  for (let i = 0; i < __timers.length; i++) {
    if (settled && __timers[i].every) continue;
    if (next < 0 || __timers[i].at < __timers[next].at || (__timers[i].at === __timers[next].at && __timers[i].id < __timers[next].id)) next = i;
  }
  if (next >= 0 && settled && __lateTimers >= __MAX_LATE_TIMERS) next = -1;
  const n = __pending.length + (next >= 0 ? 1 : 0);
  if (n === 0) return false;
  const pick = n > 1 ? __choose(n) : 0;
  if (pick < __pending.length) {
    __pending.splice(pick, 1)[0]();
    return true;
  }
  if (settled) __lateTimers++;
  const t = __timers.splice(next, 1)[0];
  if (t.at > __now) __now = t.at;
  if (t.every) __timers.push({ ...t, at: __now + t.every });
  try {
    if (typeof t.fn === "function") t.fn(...t.args);
  } catch (e) {
    if (!__outcome || __outcome.status !== "throw") __outcome = { status: "throw", error: __describe(e), uncaught: true };
    __timers.length = 0;
    __pending.length = 0;
  }
  return true;
}
`;

function replayHarnessSource(absFile: string, exportName: string, schema: TargetSchema, interleave: boolean): string {
  const params = schema.params.map((p) => p.node);
  const rest = !!schema.params.at(-1)?.rest;
  const mocks = Object.fromEntries((schema.mocks ?? []).map((m) => [m.exportName, { node: m.returns, async: m.async }]));
  return [
    `import * as m from ${JSON.stringify(absFile)};`,
    VALUES_IMPORT,
    REPLAY_RUNTIME,
    MOCK_RUNTIME,
    `const __params = ${JSON.stringify(params)};`,
    `const __mocks = ${JSON.stringify(mocks)};`,
    `const __rest = ${rest};`,
    `let __input = { args: [], mocks: {} };`,
    `const __calls = {};`,
    `globalThis.__ccNote = () => {};`,
    `const __failed = (node) => !!node.pf && !!__mocks[node.pf + "$fails"] && !!(((__input.mocks ?? {})[node.pf + "$fails"] ?? [])[0]);`,
    `globalThis.__ccMock = (name) => {
  const k = __calls[name] = (__calls[name] ?? 0) + 1;
  const mk = __mocks[name];
  const v = __val(mk.node, ((__input.mocks ?? {})[name] ?? [])[k - 1]);
  const f = __mocks[name + "$fails"];
  const failed = !!f && !!__val(f.node, ((__input.mocks ?? {})[name + "$fails"] ?? [])[k - 1]);
  if (${JSON.stringify(interleave)} && mk.async) {
    const error = failed ? new __MockFailure(name) : undefined;
    return new Promise((resolve, reject) => __pending.push(() => (error ? reject(error) : resolve(v))));
  }
  if (failed) return __mockFails(name, mk.async);
  return mk.async ? Promise.resolve(v) : v;
};`,
    `export async function replay(input) {
  __input = input;
  const f = m[${JSON.stringify(exportName)}];
  let settled = false;
  Promise.resolve()
    .then(() => {
      const args = __params.map((node, i) => __val(node, input.args[i]));
      if (!__rest) return f(...args);
      const spread = args.pop();
      return f(...args, ...(Array.isArray(spread) ? spread : []));
    })
    .then((r) => (__isGenerator(r) ? __drain(r) : r))
    .then(
      (v) => { settled = true; if (!__outcome) __outcome = { status: "return", value: v === undefined ? { $undefined: true } : v }; },
      (e) => { settled = true; if (!__outcome) __outcome = { status: "throw", error: __describe(e) }; },
    );
  const tick = () => new Promise((r) => __realSetImmediate(r));
  const failed = () => !!__outcome && !!__outcome.uncaught;
  // until the target settles: whatever it waits for
  for (;;) {
    await tick();
    if (failed() || settled) break;
    if (!__runTimer(false)) {
      await tick();
      if (failed() || settled) break;
      if (!__runTimer(false)) break;
    }
  }
  // then what it left behind, as the engine does
  while (settled && !failed()) {
    await tick();
    if (failed()) break;
    if (!__runTimer(true)) {
      await tick();
      if (failed() || !__runTimer(true)) break;
    }
  }
  return __outcome ?? { status: "hang" };
}`,
  ].join("\n");
}

/**
 * Bundles the target for a replay of inputs on Node (V8). With `base`, the
 * schema's file is the target's file in the copy of the project, and what it
 * imports from the project comes from the copy too.
 */
export async function bundleReplay(
  schema: TargetSchema,
  opts: { outDir?: string; interleave?: boolean; base?: Pick<BundleAgainst, "headRoot" | "baseRoot"> } = {},
): Promise<string> {
  const absFile = path.resolve(schema.file);
  const outDir = path.resolve(opts.outDir ?? path.join(process.cwd(), ".concolic", "build"));
  await mkdir(outDir, { recursive: true });
  const harness = replayHarnessSource(absFile, schema.exportName, schema, !!opts.interleave);
  const key = createHash("sha256").update(absFile + "#" + schema.exportName + "#replay#" + harness).digest("hex").slice(0, 12);
  const out = path.join(outDir, `${path.basename(absFile).replace(/\.[^.]+$/, "")}.${key}.replay.mjs`);
  const result = await build({
    plugins: [nodeBuiltinsPlugin("replay"), ...(opts.base ? [basePlugin(opts.base)] : []), mockPlugin(userMocks(schema), opts.base)],
    inject: [path.join(SHIMS_DIR, "replay-globals.mjs")],
    stdin: { contents: harness, resolveDir: path.dirname(absFile), sourcefile: "<replay-harness>", loader: "js" },
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node22",
    outfile: out,
    write: false,
    logLevel: "silent",
    // CommonJS shims and dependencies need require() in an ES module
    banner: { js: 'import { createRequire as __ccCreateRequire } from "node:module"; const require = __ccCreateRequire(import.meta.url);' },
  });
  await writeOutputs(result.outputFiles);
  return out;
}

// ---- validation schemas ---------------------------------------------------

/**
 * Bundles a Node module exporting `s<k>`: the value of refs[k].expr at the
 * end of refs[k].module (an `{ __ccError }` object if evaluating it threw).
 */
export async function bundleSchemas(refs: { module: string; expr: string }[], opts: { outDir?: string } = {}): Promise<string> {
  const outDir = path.resolve(opts.outDir ?? path.join(process.cwd(), ".concolic", "build"));
  await mkdir(outDir, { recursive: true });
  const entry = refs.map((r, k) => `export { __ccSchema${k} as s${k} } from ${JSON.stringify(r.module)};`).join("\n");
  const key = createHash("sha256").update(JSON.stringify(refs.map((r) => [r.module, r.expr]))).digest("hex").slice(0, 12);
  const out = path.join(outDir, `schemas.${key}.mjs`);
  const modules = new Set(refs.map((r) => r.module));
  const plugin: Plugin = {
    name: "concolic-schemas",
    setup(b) {
      b.onLoad({ filter: /.*/, namespace: "file" }, async (args) => {
        if (!modules.has(args.path)) return undefined;
        const added = refs.flatMap((r, k) =>
          r.module === args.path
            ? [`export const __ccSchema${k} = (() => { try { return (${r.expr}); } catch (e) { return { __ccError: String(e) }; } })();`]
            : [],
        );
        return {
          contents: [await readFile(args.path, "utf8"), ...added].join("\n"),
          loader: /\.[cm]?tsx?$/.test(args.path) ? (args.path.endsWith("x") ? "tsx" : "ts") : "js",
          resolveDir: path.dirname(args.path),
        };
      });
    },
  };
  const result = await build({
    plugins: [plugin, nodeBuiltinsPlugin("replay")],
    inject: [path.join(SHIMS_DIR, "replay-globals.mjs")],
    stdin: { contents: entry, resolveDir: path.dirname(refs[0]!.module), sourcefile: "<schemas>", loader: "js" },
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node22",
    outfile: out,
    write: false,
    logLevel: "silent",
    banner: { js: 'import { createRequire as __ccCreateRequire } from "node:module"; const require = __ccCreateRequire(import.meta.url);' },
  });
  await writeOutputs(result.outputFiles);
  return out;
}

/**
 * Replaces mocked exports: the mocked module becomes a facade that
 * re-exports the real module and shadows each mocked name with a stub.
 * Calls from inside the mocked module itself still reach the real function.
 */
function mockPlugin(mocks: MockSchema[], base?: Pick<BundleAgainst, "headRoot" | "baseRoot">): Plugin {
  const byModule = new Map<string, MockSchema[]>();
  // the copy's module of the same name is stubbed too
  for (const m of mocks) for (const at of base ? [m.module, baseOf(base, m.module)] : [m.module]) byModule.set(at, [...(byModule.get(at) ?? []), m]);
  return {
    name: "concolic-mocks",
    setup(b) {
      b.onLoad({ filter: /.*/, namespace: "file" }, (args) => {
        const ms = byModule.get(args.path);
        if (!ms) return undefined;
        const real = JSON.stringify(args.path + "?concolic-real");
        const stubs = ms.map((m) => `export function ${m.exportName}() { return globalThis.__ccMock(${JSON.stringify(m.exportName)}); }`);
        return { contents: [`export * from ${real};`, ...stubs].join("\n"), loader: "js", resolveDir: path.dirname(args.path) };
      });
      b.onResolve({ filter: /\?concolic-real$/ }, (args) => ({ path: args.path.replace(/\?concolic-real$/, ""), namespace: "concolic-real" }));
      b.onLoad({ filter: /.*/, namespace: "concolic-real" }, async (args) => ({
        contents: await readFile(args.path, "utf8"),
        loader: args.path.endsWith(".ts") || args.path.endsWith(".mts") ? "ts" : "js",
        resolveDir: path.dirname(args.path),
      }));
    },
  };
}

// ---- the other version ------------------------------------------------------

/**
 * What the copy of a project imports resolves as it would in the project
 * itself, except that the project's own files (workspace packages behind
 * node_modules links included) are taken from the copy. A copy has no
 * node_modules of its own: it lives inside the project, so those are found by
 * walking up, and are shared. Relative imports already stay in the copy.
 */
function basePlugin(a: Pick<BundleAgainst, "headRoot" | "baseRoot">): Plugin {
  const inCopy = (file: string) => file === a.baseRoot || file.startsWith(a.baseRoot + path.sep);
  return {
    name: "concolic-base",
    setup(b) {
      b.onResolve({ filter: /^[^./]/ }, async (args) => {
        if (args.pluginData?.concolicBase || !inCopy(args.importer)) return undefined;
        const ask = (resolveDir: string) =>
          b.resolve(args.path, { importer: args.importer, kind: args.kind, resolveDir, pluginData: { concolicBase: true } });
        let r = await ask(args.resolveDir);
        // something the revision brought that the project has no copy of
        if (r.errors.length) r = await ask(path.join(a.headRoot, path.relative(a.baseRoot, args.resolveDir)));
        if (r.errors.length || r.external || !path.isAbsolute(r.path)) return r.errors.length ? undefined : r;
        const rel = path.relative(a.headRoot, r.path);
        const shared = rel.startsWith("..") || path.isAbsolute(rel) || rel.split(path.sep).some((x) => x === "node_modules" || x === ".concolic");
        const mapped = path.join(a.baseRoot, rel);
        return shared || !existsSync(mapped) ? r : { ...r, path: mapped };
      });
    },
  };
}
