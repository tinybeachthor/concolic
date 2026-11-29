// Captures the calls a project's passing tests make to target functions, by
// running its Vitest and node:test tests with the targets' modules wrapped.
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import ts from "typescript";
import { countSkip, type CallOutcome, type Seed } from "../seeds.ts";

export type TestRunner = "vitest" | "node";

export interface CaptureTarget {
  file: string;
  exportName: string;
  /** record the calls to this function instead, matched by argument position */
  from?: { file: string; exportName: string };
}

export interface CaptureOptions {
  /** the project the tests belong to (see projectRoot) */
  root: string;
  targets: CaptureTarget[];
  /** only this runner (default: every one the project's tests use) */
  runner?: TestRunner;
  /** per runner, default 60000 */
  timeoutMs?: number;
  /** extra Node arguments for node:test, e.g. ["--import", "tsx"] */
  nodeArgs?: string[];
}

export interface CapturedCall {
  args: unknown[];
  outcome: CallOutcome;
  /** the test's full name */
  test: string;
  file: string;
  /** made by the test file itself */
  direct: boolean;
}

export interface TargetCapture {
  file: string;
  exportName: string;
  calls: CapturedCall[];
  /** calls not usable as seeds, by reason */
  skipped: Record<string, number>;
}

export interface CaptureReport {
  targets: TargetCapture[];
  runners: TestRunner[];
  tests: { passed: number; failed: number };
  /** test files that ran */
  testFiles: string[];
  errors: string[];
  ms: number;
}

const MAX_CALLS = 2000;
const here = (name: string) => fileURLToPath(new URL(name, import.meta.url));

/** the directory whose tests cover `file`: the working directory, else the nearest package */
export function projectRoot(file: string, cwd = process.cwd()): string {
  const inside = (dir: string) => !path.relative(dir, file).startsWith("..") && !path.isAbsolute(path.relative(dir, file));
  if (inside(cwd)) return cwd;
  for (let dir = path.dirname(file); ; dir = path.dirname(dir)) {
    if (existsSync(path.join(dir, "package.json"))) return dir;
    if (dir === path.dirname(dir)) return path.dirname(file);
  }
}

/** vitest/node as the project would load it, else this package's */
function findVitest(root: string): string | undefined {
  const own = fileURLToPath(new URL("../../../../", import.meta.url));
  for (const start of [root, own]) {
    for (let dir = start; ; dir = path.dirname(dir)) {
      const pkg = path.join(dir, "node_modules", "vitest", "package.json");
      if (existsSync(pkg)) {
        const entry = (JSON.parse(readFileSync(pkg, "utf8")) as { exports?: Record<string, unknown> }).exports?.["./node"];
        const target = pick(entry);
        return target ? path.join(path.dirname(pkg), target) : undefined;
      }
      if (dir === path.dirname(dir)) break;
    }
  }
  return undefined;
}

/** the ESM file of a package.json exports entry */
function pick(entry: unknown): string | undefined {
  if (typeof entry === "string") return entry;
  if (!entry || typeof entry !== "object") return undefined;
  const o = entry as Record<string, unknown>;
  return pick(o.import ?? o.node ?? o.default);
}

const SKIPPED_DIRS = new Set(["node_modules", ".git", ".concolic", ".claude", "build", "dist", "coverage", "fixtures"]);

function walk(dir: string, out: string[], depth = 0): string[] {
  if (depth > 12) return out;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (!SKIPPED_DIRS.has(e.name)) walk(p, out, depth + 1);
    } else if (/\.[cm]?[jt]sx?$/.test(e.name) && !e.name.endsWith(".d.ts")) out.push(p);
  }
  return out;
}

/** files that import node:test and, directly or not, one of `modules` */
export async function nodeTestFiles(root: string, modules: string[]): Promise<string[]> {
  const candidates = walk(root, []).filter((f) => /["']node:test["']/.test(readFileSync(f, "utf8")));
  const wanted = new Set(modules);
  const reaching = async (entry: string): Promise<boolean> => {
    try {
      const r = await build({
        entryPoints: [entry],
        absWorkingDir: root,
        bundle: true,
        write: false,
        metafile: true,
        platform: "node",
        format: "esm",
        packages: "external",
        logLevel: "silent",
        outdir: path.join(root, ".concolic", "unused"),
      });
      return Object.keys(r.metafile.inputs).some((f) => wanted.has(path.resolve(root, f)));
    } catch {
      // a file esbuild cannot follow is run: it may well import a target
      return true;
    }
  };
  const found = await Promise.all(candidates.map(reaching));
  return candidates.filter((_f, i) => found[i]);
}

/** whether a module has a default export, and ES syntax at all */
function moduleShape(file: string): { esm: boolean; hasDefault: boolean } {
  const sf = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
  let esm = false;
  let hasDefault = false;
  for (const s of sf.statements) {
    const mods = ts.canHaveModifiers(s) ? (ts.getModifiers(s) ?? []) : [];
    if (ts.isImportDeclaration(s) || ts.isExportDeclaration(s)) esm = true;
    if (mods.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) esm = true;
    if (mods.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword)) hasDefault = true;
    if (ts.isExportAssignment(s)) {
      esm = true;
      if (!s.isExportEquals) hasDefault = true;
    }
    if (ts.isExportDeclaration(s) && s.exportClause && ts.isNamedExports(s.exportClause)) {
      if (s.exportClause.elements.some((e) => e.name.text === "default")) hasDefault = true;
    }
  }
  return { esm, hasDefault };
}

/** runs a process group, killed after the timeout; returns why it failed */
function runProcess(args: string[], cwd: string, env: NodeJS.ProcessEnv, timeoutMs: number): Promise<{ code: number | null; output: string }> {
  return new Promise((resolve) => {
    const proc = spawn(process.execPath, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"], detached: true });
    let output = "";
    const keep = (d: string) => (output = (output + d).slice(-4000));
    proc.stdout.setEncoding("utf8").on("data", keep);
    proc.stderr.setEncoding("utf8").on("data", keep);
    const kill = () => {
      try {
        process.kill(-proc.pid!, "SIGKILL");
      } catch {
        proc.kill("SIGKILL");
      }
    };
    const timer = setTimeout(kill, timeoutMs);
    proc.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, output });
    });
    proc.on("error", (e) => resolve({ code: 1, output: String(e) }));
  });
}

type Line =
  | { type: "call"; target: number; test: string | null; file: string; direct: boolean; outcome: CallOutcome; args?: unknown[]; why?: string }
  | { type: "test"; test: string; name: string; file: string; passed: boolean }
  | { type: "file"; file: string; ok: boolean }
  | { type: "error"; message: string };

function readLines(dir: string): Line[] {
  const out: Line[] = [];
  for (const name of readdirSync(dir).sort()) {
    for (const line of readFileSync(path.join(dir, name), "utf8").split("\n")) {
      if (!line) continue;
      try {
        out.push(JSON.parse(line) as Line);
      } catch {
        // a line cut off by the timeout
      }
    }
  }
  return out;
}

export async function captureTests(o: CaptureOptions): Promise<CaptureReport> {
  const t0 = performance.now();
  const root = realpathSync(o.root);
  const timeoutMs = o.timeoutMs ?? 60_000;
  const report: CaptureReport = {
    targets: o.targets.map((t) => ({ file: path.resolve(t.file), exportName: t.exportName, calls: [], skipped: {} })),
    runners: [],
    tests: { passed: 0, failed: 0 },
    testFiles: [],
    errors: [],
    ms: 0,
  };
  const modules: Record<string, { hasDefault: boolean; esm: boolean; wraps: { name: string; id: number }[] }> = {};
  o.targets.forEach((t, id) => {
    const { file, exportName } = t.from ?? t;
    const real = realpathSync(path.resolve(file));
    modules[real] ??= { ...moduleShape(real), wraps: [] };
    modules[real].wraps.push({ name: exportName, id });
  });
  const esm = Object.fromEntries(Object.entries(modules).filter(([file, m]) => m.esm || (report.errors.push(`${file}: CommonJS modules are not captured`), false)));
  if (!Object.keys(esm).length) return { ...report, ms: performance.now() - t0 };

  const dir = mkdtempSync(path.join(os.tmpdir(), "concolic-capture-"));
  try {
    const env = (extra: object): NodeJS.ProcessEnv => ({
      ...process.env,
      // no new snapshots are written
      CI: "true",
      NODE_TEST_CONTEXT: undefined,
      CONCOLIC_CAPTURE: JSON.stringify({ dir, root, modules: esm, maxCalls: MAX_CALLS, ...extra }),
    });
    const ran = async (runner: TestRunner, args: string[], extra: object) => {
      report.runners.push(runner);
      const before = readLines(dir).filter((l) => l.type === "file").length;
      const r = await runProcess(args, root, env(extra), timeoutMs);
      const files = readLines(dir).filter((l) => l.type === "file").length - before;
      if (r.code === null) report.errors.push(`${runner}: stopped after ${timeoutMs} ms; the tests that finished are used`);
      else if (r.code !== 0 && !files) report.errors.push(`${runner} failed: ${r.output.trim().slice(-800)}`);
    };

    if (o.runner !== "node") {
      const vitest = findVitest(root);
      const config = readdirSync(root).some((f) => /^vite(st)?\.(config|workspace)\.[cm]?[jt]s$/.test(f));
      const pkg = existsSync(path.join(root, "package.json")) ? readFileSync(path.join(root, "package.json"), "utf8") : "";
      const used = o.runner === "vitest" || config || /"vitest"/.test(pkg) || walk(root, []).some((f) => /from ["']vitest["']/.test(readFileSync(f, "utf8")));
      if (used && vitest) await ran("vitest", [here("./vitest-runner.mjs")], { vitest });
      else if (used) report.errors.push("vitest: not installed");
    }
    if (o.runner !== "vitest") {
      const files = await nodeTestFiles(root, Object.keys(esm));
      if (files.length) {
        const register = pathToFileURL(here("./node-register.mjs")).href;
        await ran("node", [...(o.nodeArgs ?? []), "--import", register, "--test", ...files], {});
      }
    }
    if (!report.runners.length && !report.errors.length) report.errors.push("no Vitest or node:test tests found that import the targets");
    collect(readLines(dir), report);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  report.ms = performance.now() - t0;
  return report;
}

/** keeps the calls of passing tests (outside tests: of passing files) */
function collect(lines: Line[], report: CaptureReport): void {
  const tests = new Map<string, { name: string; passed: boolean }>();
  const files = new Map<string, boolean>();
  for (const l of lines) {
    if (l.type === "test") {
      tests.set(l.test, l);
      report.tests[l.passed ? "passed" : "failed"]++;
    } else if (l.type === "file") files.set(l.file, (files.get(l.file) ?? true) && l.ok);
    else if (l.type === "error") report.errors.push(l.message);
  }
  report.testFiles = [...files.keys()].sort();
  for (const l of lines) {
    if (l.type !== "call") continue;
    const target = report.targets[l.target];
    if (!target) continue;
    const test = l.test === null ? undefined : tests.get(l.test);
    const passed = l.test === null ? files.get(l.file) : test?.passed;
    if (passed !== true) countSkip(target.skipped, passed === false ? "call of a failing test" : "call of a test that did not finish");
    else if (!l.args) countSkip(target.skipped, `not representable: ${l.why}`);
    else {
      const name = test?.name ?? `(outside tests) ${path.basename(l.file)}`;
      target.calls.push({ args: l.args, outcome: l.outcome, test: name, file: l.file, direct: l.direct });
    }
  }
}

/** the seeds of one target's captured calls */
export function seedsOf(capture: TargetCapture, mocks: ReadonlyMap<string, string[]> = new Map()): Seed[] {
  return capture.calls.map((c) => ({
    input: { args: c.args, mocks: {} },
    call: true,
    kind: "test",
    source: c.test,
    file: c.file,
    outcome: c.outcome,
    direct: c.direct,
    mocks: mocks.get(c.file),
  }));
}
