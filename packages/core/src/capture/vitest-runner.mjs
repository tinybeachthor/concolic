// Runs the Vitest tests related to the target modules with their calls
// recorded. Usage: node vitest-runner.mjs, settings in CONCOLIC_CAPTURE:
// { dir, root, vitest: <path of vitest/node>, modules: { file: { hasDefault, wraps } } }.
import { appendFileSync, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { facadeSource } from "./facade.mjs";

const settings = JSON.parse(process.env.CONCOLIC_CAPTURE);
const { createVitest } = await import(pathToFileURL(settings.vitest).href);
const runtime = fileURLToPath(new URL("./runtime.mjs", import.meta.url));
const REAL = "?concolic-real";
const result = (record) => appendFileSync(path.join(settings.dir, "results.jsonl"), JSON.stringify(record) + "\n");

// the current test; calls outside one belong to the test file
const context = `() => {
  const t = __ccVitest.TestRunner?.getCurrentTest?.();
  const file = t?.file?.filepath ?? __ccVitest.expect.getState().testPath;
  return { test: t?.id ?? null, file };
}`;

const plugin = {
  name: "concolic-capture",
  enforce: "pre",
  // one test at a time, so that a call belongs to the current test; set per
  // project, where the option on createVitest does not reach
  configureVitest({ project }) {
    project.config.maxConcurrency = 1;
    // the facade depends on the targets: a cached transform would not
    project.config.fsModuleCache = false;
  },
  resolveId(id) {
    if (!id.endsWith(REAL)) return undefined;
    const file = id.slice(0, -REAL.length);
    return (existsSync(file) ? file : path.join(settings.root, file)) + REAL;
  },
  load(id) {
    const m = settings.modules[id];
    if (!m) return undefined;
    return facadeSource({ ...m, real: id + REAL, runtime, imports: [`import * as __ccVitest from "vitest";`], context });
  },
};

const reporter = {
  onTestCaseResult(test) {
    const passed = test.result().state === "passed" && !test.options.fails;
    result({ type: "test", test: test.id, name: test.fullName, file: test.module.moduleId, passed });
  },
  onTestModuleEnd(module) {
    result({ type: "file", file: module.moduleId, ok: module.state() === "passed" });
  },
};

const vitest = await createVitest(
  {
    root: settings.root,
    watch: false,
    related: Object.keys(settings.modules),
    reporters: [reporter],
    maxConcurrency: 1,
    fsModuleCache: false,
    passWithNoTests: true,
    allowOnly: true,
    coverage: { enabled: false },
    typecheck: { enabled: false },
  },
  { plugins: [plugin] },
);
await vitest.start();
for (const e of vitest.state.getUnhandledErrors()) result({ type: "error", message: String(e?.message ?? e) });
await vitest.close();
process.exit(0);
