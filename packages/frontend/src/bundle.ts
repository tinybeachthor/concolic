// Bundles a TypeScript target function plus a harness into one script that
// ccrun can load. The harness installs __cc.entry, which receives the run
// input ({ args: [...] }), wraps schema-typed arguments as symbolic values,
// and calls the target.
import { build, type Plugin } from "esbuild";
import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { builtinModules } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { MockSchema, TargetSchema } from "./schema.ts";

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

export interface BundleOptions {
  /** directory for build output; defaults to <cwd>/.concolic/build */
  outDir?: string;
  /** when given, arguments of supported types become symbolic inputs */
  schema?: TargetSchema;
}

// Walks a schema at run time and wraps every leaf as a symbolic input named
// by its path: arg0, arg0.user.name, arg0.items[1], arg0.items.length,
// arg0.note$present. Kept in sync with packages/core/src/inputs.ts.
const SYMBOLIZER = `
const __isU = (v) => v !== null && typeof v === "object" && v.$undefined === true;
const __altOf = (node, v) => node.alts.findIndex((a) =>
  a.kind === "boolean" ? typeof v === "boolean"
  : (a.kind === "number" ? typeof v === "number" : typeof v === "string") && (!a.literals || a.literals.includes(v)));
const __dflt = (a) => a.kind === "boolean" ? false : a.example !== undefined ? a.example : a.literals ? a.literals[0] : a.kind === "number" ? 0 : "";
// a value outside the schema, passed through as it is
const __raw = (v) => {
  if (__isU(v)) return undefined;
  if (Array.isArray(v)) return v.map(__raw);
  if (v === null || typeof v !== "object") return v;
  const o = {};
  for (const k of Object.keys(v)) if (k !== "__proto__") o[k] = __raw(v[k]);
  return o;
};
// inputs the controller runs concrete (not traced): variable names
let __concrete = null;
const __c = (name) => __concrete !== null && __concrete.has(name);
function __sym(node, path, v) {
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
      for (const f of node.fields) o[f.name] = __sym(f.node, path + "." + f.name, src[f.name]);
      return o;
    }
    case "array": {
      const xs = (Array.isArray(v) ? v : []).map((e, i) => __sym(node.element, path + "[" + i + "]", e));
      return __c(path + ".length") ? xs : __cc.symArray(path + ".length", xs);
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
      for (let i = 0; i < node.alts.length; i++) {
        if (t === i) return __sym(node.alts[i], path, i === k ? v : __dflt(node.alts[i]));
      }
      return __sym(node.alts[0], path, __dflt(node.alts[0]));
    }
    case "optional":
      if (v === null || v === undefined || __isU(v)) {
        return __c(path + "$present") ? (node.absent === "null" ? null : undefined) : __cc.symAbsent(path + "$present", node.absent === "null");
      }
      return __c(path + "$present") ? __sym(node.inner, path, v) : __cc.symPresent(path + "$present", __sym(node.inner, path, v));
    default:
      return __raw(v);
  }
}
`;

function harnessSource(absFile: string, exportName: string, schema?: TargetSchema): string {
  const lines = [
    `import * as m from ${JSON.stringify(absFile)};`,
    `const f = m[${JSON.stringify(exportName)}];`,
    `if (typeof f !== "function") throw new Error(${JSON.stringify(
      `export ${exportName} of ${absFile} is not a function`,
    )});`,
  ];
  if (schema) {
    const params = schema.params.map((p) => ({ varName: p.varName, node: p.node }));
    const mocks = Object.fromEntries((schema.mocks ?? []).map((m) => [m.exportName, { node: m.returns, async: m.async }]));
    lines.push(SYMBOLIZER);
    lines.push(`const __params = ${JSON.stringify(params)};`);
    // each call k of a mocked function returns symbolic input mock.<name>#k
    lines.push(`const __mocks = ${JSON.stringify(mocks)};`);
    lines.push(`let __mockInput = {};`);
    lines.push(`const __mockCalls = {};`);
    lines.push(`globalThis.__ccMock = (name) => {
  const k = __mockCalls[name] = (__mockCalls[name] ?? 0) + 1;
  const m = __mocks[name];
  // a resumed run gets the new input here (see sym_resume in the engine)
  const src = __cc.resumeInput ? (__cc.resumeInput.mocks ?? {}) : __mockInput;
  if (__cc.resumeInput) __concrete = __cc.resumeInput.concrete ? new Set(__cc.resumeInput.concrete) : null;
  const v = __sym(m.node, "mock." + name + "#" + (k - 1), (src[name] ?? [])[k - 1]);
  return m.async ? Promise.resolve(v) : v;
};`);
    lines.push(`__cc.entry = (input) => {
  __mockInput = input.mocks ?? {};
  __concrete = input.concrete ? new Set(input.concrete) : null;
  return f(...__params.map((p, i) => __sym(p.node, p.varName, input.args[i])));
};`);
  } else {
    lines.push(`__cc.entry = (input) => f(...input.args.map((v) => (v !== null && typeof v === "object" && v.$undefined === true ? undefined : v)));`);
  }
  return lines.join("\n");
}

export async function bundleTarget(target: Target, opts: BundleOptions = {}): Promise<BundleResult> {
  const absFile = path.resolve(target.file);
  const outDir = path.resolve(opts.outDir ?? path.join(process.cwd(), ".concolic", "build"));
  await mkdir(outDir, { recursive: true });
  const harness = harnessSource(absFile, target.exportName, opts.schema);
  const key = createHash("sha256").update(absFile + "#" + target.exportName + "#" + harness).digest("hex").slice(0, 12);
  const bundlePath = path.join(outDir, `${path.basename(absFile).replace(/\.[^.]+$/, "")}.${key}.js`);

  const result = await build({
    plugins: [nodeBuiltinsPlugin("engine"), mockPlugin(userMocks(opts.schema))],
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

const SHIMS_DIR = fileURLToPath(new URL("../shims/", import.meta.url));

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

/** in V8 replay only the symbolic sources are shimmed */
const REPLAY_SHIMS: Record<string, string> = {
  fs: "fs.cjs",
  "fs/promises": "fs-promises.cjs",
  process: "process.cjs",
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
const __isU = (v) => v !== null && typeof v === "object" && v.$undefined === true;
const __altOf = (node, v) => node.alts.findIndex((a) =>
  a.kind === "boolean" ? typeof v === "boolean"
  : (a.kind === "number" ? typeof v === "number" : typeof v === "string") && (!a.literals || a.literals.includes(v)));
const __dflt = (a) => a.kind === "boolean" ? false : a.example !== undefined ? a.example : a.literals ? a.literals[0] : a.kind === "number" ? 0 : "";
// a value outside the schema, passed through as it is
const __raw = (v) => {
  if (__isU(v)) return undefined;
  if (Array.isArray(v)) return v.map(__raw);
  if (v === null || typeof v !== "object") return v;
  const o = {};
  for (const k of Object.keys(v)) if (k !== "__proto__") o[k] = __raw(v[k]);
  return o;
};
function __val(node, v) {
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
    case "array": return (Array.isArray(v) ? v : []).map((e) => __val(node.element, e));
    case "union": {
      const src = v !== null && typeof v === "object" ? v : {};
      const variant = node.variants.find((x) => x.tag === src[node.discriminant]) ?? node.variants[0];
      return __val(variant.node, { ...src, [node.discriminant]: variant.tag });
    }
    case "alts": {
      const k = __altOf(node, v);
      return k < 0 ? __dflt(node.alts[0]) : __val(node.alts[k], v);
    }
    case "optional":
      if (v === null || v === undefined || __isU(v)) return node.absent === "null" ? null : undefined;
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
const __describe = (e) => (e instanceof Error ? { name: e.name, message: e.message, stack: String(e.stack || "") } : { name: typeof e, message: String(e) });
function __runTimer() {
  if (!__timers.length) return false;
  let next = 0;
  for (let i = 1; i < __timers.length; i++) {
    if (__timers[i].at < __timers[next].at || (__timers[i].at === __timers[next].at && __timers[i].id < __timers[next].id)) next = i;
  }
  const t = __timers.splice(next, 1)[0];
  if (t.at > __now) __now = t.at;
  if (t.every) __timers.push({ ...t, at: __now + t.every });
  try {
    if (typeof t.fn === "function") t.fn(...t.args);
  } catch (e) {
    if (!__outcome || __outcome.status !== "throw") __outcome = { status: "throw", error: __describe(e), uncaught: true };
    __timers.length = 0;
  }
  return true;
}
`;

function replayHarnessSource(absFile: string, exportName: string, schema: TargetSchema): string {
  const params = schema.params.map((p) => p.node);
  const mocks = Object.fromEntries((schema.mocks ?? []).map((m) => [m.exportName, { node: m.returns, async: m.async }]));
  return [
    `import * as m from ${JSON.stringify(absFile)};`,
    REPLAY_RUNTIME,
    `const __params = ${JSON.stringify(params)};`,
    `const __mocks = ${JSON.stringify(mocks)};`,
    `let __input = { args: [], mocks: {} };`,
    `const __calls = {};`,
    `globalThis.__ccNote = () => {};`,
    `globalThis.__ccMock = (name) => {
  const k = __calls[name] = (__calls[name] ?? 0) + 1;
  const mk = __mocks[name];
  const v = __val(mk.node, ((__input.mocks ?? {})[name] ?? [])[k - 1]);
  return mk.async ? Promise.resolve(v) : v;
};`,
    `export async function replay(input) {
  __input = input;
  const f = m[${JSON.stringify(exportName)}];
  let settled = false;
  Promise.resolve()
    .then(() => f(...__params.map((node, i) => __val(node, input.args[i]))))
    .then(
      (v) => { settled = true; if (!__outcome) __outcome = { status: "return", value: v === undefined ? { $undefined: true } : v }; },
      (e) => { settled = true; if (!__outcome) __outcome = { status: "throw", error: __describe(e) }; },
    );
  for (;;) {
    await new Promise((r) => __realSetImmediate(r));
    if (__outcome && (settled || __outcome.uncaught)) break;
    if (!__runTimer()) {
      await new Promise((r) => __realSetImmediate(r));
      if (__outcome) break;
      if (!__runTimer()) break;
    }
  }
  return __outcome ?? { status: "hang" };
}`,
  ].join("\n");
}

/** Bundles the target for a replay of inputs on Node (V8). */
export async function bundleReplay(schema: TargetSchema, opts: { outDir?: string } = {}): Promise<string> {
  const absFile = path.resolve(schema.file);
  const outDir = path.resolve(opts.outDir ?? path.join(process.cwd(), ".concolic", "build"));
  await mkdir(outDir, { recursive: true });
  const harness = replayHarnessSource(absFile, schema.exportName, schema);
  const key = createHash("sha256").update(absFile + "#" + schema.exportName + "#replay#" + harness).digest("hex").slice(0, 12);
  const out = path.join(outDir, `${path.basename(absFile).replace(/\.[^.]+$/, "")}.${key}.replay.mjs`);
  const result = await build({
    plugins: [nodeBuiltinsPlugin("replay"), mockPlugin(userMocks(schema))],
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
function mockPlugin(mocks: MockSchema[]): Plugin {
  const byModule = new Map<string, MockSchema[]>();
  for (const m of mocks) byModule.set(m.module, [...(byModule.get(m.module) ?? []), m]);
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
