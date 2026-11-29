// Preload (--import) for `node --test`: records the calls each test makes to
// the targets. Settings in CONCOLIC_CAPTURE: { dir, modules: { file: {...} } }.
import { registerHooks } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { facadeSource } from "./facade.mjs";
import { write } from "./runtime.mjs";

// only in the processes that run test files, not in the runner itself
if (process.env.NODE_TEST_CONTEXT && process.env.CONCOLIC_CAPTURE) {
  const settings = JSON.parse(process.env.CONCOLIC_CAPTURE);
  const runtime = new URL("./runtime.mjs", import.meta.url).href;
  const REAL = "?concolic-real";
  const modules = new Map(Object.entries(settings.modules).map(([file, m]) => [pathToFileURL(file).href, m]));
  const format = (url) => (/\.m?ts(\?|$)/.test(url) ? "module-typescript" : "module");

  registerHooks({
    load(url, context, nextLoad) {
      const m = modules.get(url);
      if (m) {
        const source = facadeSource({ ...m, real: url + REAL, runtime, context: "() => globalThis.__ccNodeTest()" });
        return { format: "module", source, shortCircuit: true };
      }
      if (url.endsWith(REAL)) return nextLoad(url, { ...context, format: format(url) });
      return nextLoad(url, context);
    },
  });

  const file = path.resolve(process.argv[1] ?? "");
  const running = [];
  let count = 0;
  let failed = false;
  globalThis.__ccNodeTest = () => ({ test: running.at(-1) ?? null, file });
  const { beforeEach, afterEach } = await import("node:test");
  beforeEach(() => {
    running.push(`${process.pid}:${count++}`);
  });
  afterEach((t) => {
    const test = running.pop();
    if (!t.passed) failed = true;
    write({ type: "test", test, name: t.fullName ?? t.name, file, passed: !!t.passed });
  });
  process.on("exit", (code) => write({ type: "file", file, ok: code === 0 && !failed }));
}
