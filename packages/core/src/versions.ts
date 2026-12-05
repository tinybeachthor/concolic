// Does a target still do what it did? Runs the target's changed version beside
// its version at another revision, on the same inputs, and reports the inputs
// where the results differ. The harness calls both and compares their results
// with ordinary code (see COMPARISON in packages/frontend/src/bundle.ts), so
// the solver looks for such inputs as it looks for any branch side.
//
// Every intended change is a difference too: these are questions for a person
// or an agent, not failures.
import { existsSync, realpathSync } from "node:fs";
import path from "node:path";
import { baseOf, extractSchema, type SchemaNode } from "../../frontend/src/index.ts";
import { copyBase } from "./base.ts";
import { changedLines, mergeRanges } from "./diff.ts";
import type { RunInput } from "./inputs.ts";
import { Session, type Finding, type Focus } from "./session.ts";

export interface CompareOptions {
  /** the revision to compare with (default origin/main): the commit HEAD's branch left it at */
  base?: string;
  /**
   * where .concolic lives (default the top of the target's git work tree): the
   * copy of the base goes there, and what it imports from node_modules is
   * found by walking up from it
   */
  projectRoot?: string;
  /** wall time for all of it (default 20 s) */
  timeMs?: number;
  /** runs of the search (default: until the time is up or it stalls) */
  maxRuns?: number;
  /**
   * Where to look first (default: what changed since the base, in the files
   * the target is built from). Without any, the search is not directed.
   */
  focus?: Focus[];
  /**
   * Also look for inputs with the solver (default false). Off, only the inputs
   * given or the session's own are run on both versions. On, a third of the
   * time more bugs are found, at several times the cost: measured in
   * scripts/bench-versions.ts (see the README).
   */
  search?: boolean;
  /** inputs to run first (default: those of the session's runs that added coverage or findings) */
  inputs?: RunInput[];
  log?: (line: string) => void;
}

export interface CompareReport {
  /** the commit compared with */
  base: string;
  /** set when nothing could be compared, and why */
  skipped?: string;
  /** differences V8 reproduces, each as a finding: where they differ, and what each version returned */
  differences: Finding[];
  /** found in the engine, not reproduced on Node: engine or shim artifacts */
  unconfirmed: number;
  /** runs of a version that timed out, crashed or failed in the harness */
  notCompared: number;
  /** runs that read files or the environment: the versions' reads cannot be told apart */
  reads: number;
  inputs: { run: number; available: number };
  /** runs the search added */
  searchRuns: number;
  /** the regions the search was directed at, as file:first-last */
  focus: string[];
  elapsedMs: number;
}

/**
 * The inputs of a session's runs worth keeping, greedily in order: a run
 * counts if it executed a branch side no earlier kept run did, or first hit a
 * finding. With mutation, sides taken on data that is not an input count too.
 * Seeds count only with `seeds`: their inputs live in the tests or the schema.
 */
export function keptInputs(s: Session, seeds = false): RunInput[] {
  const firsts = new Set(s.findings().map((f) => f.firstRun));
  const covered = new Set<string>();
  const edges = new Set<number>();
  const out: RunInput[] = [];
  for (const r of s.runs) {
    const mine = seeds || !r.seed;
    let adds = mine && firsts.has(r.id);
    for (const e of (s.opts.mutate && r.sym?.cov) || []) {
      if (!edges.has(e)) {
        edges.add(e);
        adds ||= mine;
      }
    }
    for (const [site, taken] of r.decisions) {
      const k = `${site}|${taken}`;
      if (!covered.has(k)) {
        covered.add(k);
        adds ||= mine;
      }
    }
    if (adds) out.push(r.input);
  }
  return out;
}

/** why two versions' parameters cannot be given the same inputs, if they cannot */
function incompatible(head: Session, baseFile: string): string | undefined {
  const o = { tsconfig: head.opts.tsconfig, maxArrayLength: head.opts.maxArrayLength };
  let was;
  try {
    was = extractSchema({ file: baseFile, exportName: head.opts.exportName }, o);
  } catch (e) {
    return `the base has no such function: ${(e as Error).message}`;
  }
  const now = extractSchema({ file: head.opts.file, exportName: head.opts.exportName }, o);
  const same = (a: SchemaNode, b: SchemaNode) => JSON.stringify(a) === JSON.stringify(b);
  if (was.params.length > now.params.length) return "the base takes more parameters";
  for (let i = 0; i < was.params.length; i++) {
    const [a, b] = [was.params[i]!, now.params[i]!];
    if (!same(a.node, b.node) || !!a.rest !== !!b.rest) return `parameter ${b.name} has another type than in the base`;
  }
  const added = now.params.slice(was.params.length).find((p) => !p.optional);
  if (added) return `parameter ${added.name} is new and required`;
  return undefined;
}

/**
 * Compares `head`'s target with the same target at `o.base`. The session's
 * assumptions and mocks carry over, and its runs supply the first inputs; it
 * is left as it was.
 */
export async function compareVersions(head: Session, o: CompareOptions = {}): Promise<CompareReport> {
  const t0 = performance.now();
  const log = o.log ?? (() => {});
  const budget = o.timeMs ?? 20_000;
  const report: CompareReport = {
    base: "",
    differences: [],
    unconfirmed: 0,
    notCompared: 0,
    reads: 0,
    inputs: { run: 0, available: 0 },
    searchRuns: 0,
    focus: [],
    elapsedMs: 0,
  };
  const skip = (why: string): CompareReport => ({ ...report, skipped: why, elapsedMs: performance.now() - t0 });

  const copy = copyBase(o.base ?? "origin/main", { cwd: path.dirname(head.opts.file), projectRoot: o.projectRoot });
  report.base = copy.sha;
  // git reports resolved paths (e.g. macOS /var -> /private/var)
  const baseFile = baseOf(copy, realpathSync(head.opts.file));
  if (!existsSync(baseFile)) return skip(`${path.relative(copy.headRoot, realpathSync(head.opts.file))} does not exist at ${copy.sha.slice(0, 10)}`);
  const why = incompatible(head, baseFile);
  if (why) return skip(why);

  // what the target is built from, and which of it changed
  let focus = o.focus;
  if (!focus) {
    try {
      const changed = changedLines(o.base ?? "origin/main", path.dirname(head.opts.file));
      const here = head.sources().filter((f) => f.startsWith(copy.headRoot + path.sep) && !f.startsWith(copy.baseRoot + path.sep));
      focus = here.flatMap((file) => mergeRanges(changed.get(file) ?? []).map(([startLine, endLine]) => ({ file, startLine, endLine })));
      if (!focus.length) return skip(`nothing the target is built from has changed since ${copy.sha.slice(0, 10)}`);
    } catch (e) {
      log(`git diff failed (${(e as Error).message.split("\n")[0]}): the search is not directed`);
      focus = [];
    }
  }
  report.focus = focus.map((f) => `${path.relative(copy.headRoot, f.file)}:${f.startLine}-${f.endLine}`);

  const cmp = await Session.create({
    ...head.opts,
    metricsFile: undefined,
    cacheDir: path.join(o.projectRoot ?? copy.headRoot, ".concolic", "cache-compare"),
    replayOnV8: true,
    against: { baseFile, headRoot: copy.headRoot, baseRoot: copy.baseRoot },
  });
  try {
    for (const m of (head.schema.mocks ?? []).filter((x) => !x.builtin)) {
      try {
        await cmp.mock(m.module, m.exportName);
      } catch (e) {
        return skip(`cannot mock ${m.exportName} in both versions: ${(e as Error).message}`);
      }
    }
    for (const a of head.assumptions) {
      try {
        await cmp.assume(a.expr);
      } catch (e) {
        log(`assumption ${a.expr} left out: ${(e as Error).message}`);
      }
    }

    // inputs known to reach different code first: most differences are there
    let inputs = o.inputs ?? keptInputs(head, true);
    // a function without branches adds no coverage to keep, and still has results
    if (!inputs.length && head.runs.length) inputs = [head.runs[0]!.input];
    report.inputs.available = inputs.length;
    const seen = new Set<string>();
    const inputsUntil = t0 + budget * (o.search ? 0.35 : 1);
    for (const input of inputs) {
      if (performance.now() > inputsUntil) break;
      const key = JSON.stringify(input);
      if (seen.has(key)) continue;
      seen.add(key);
      await cmp.runInput(input);
      report.inputs.run++;
    }

    if (o.search) {
      const before = cmp.runs.length;
      const regions = focus.length ? focus : [undefined];
      // the last share is for the whole target: a change can matter where it was not made
      const shares = focus.length ? focus.length + 1 : 1;
      for (let i = 0; i < regions.length; i++) {
        const left = t0 + budget - performance.now();
        if (left < 100) break;
        cmp.setFocus(regions[i]);
        await cmp.explore({ stopWhen: "plateau", timeMs: left / (shares - i), maxRuns: o.maxRuns ?? 1_000_000 });
      }
      if (focus.length && t0 + budget - performance.now() > 500) {
        cmp.setFocus(undefined);
        await cmp.explore({ stopWhen: "plateau", timeMs: t0 + budget - performance.now(), maxRuns: o.maxRuns ?? 1_000_000 });
      }
      report.searchRuns = cmp.runs.length - before;
    }

    // differences found by running inputs have not been replayed yet
    for (const f of cmp.findings()) if (f.name === "BehaviorChange" && !f.v8) await cmp.replayFinding(f.id);
    for (const f of cmp.findings()) {
      if (f.name !== "BehaviorChange") report.notCompared++;
      else if (f.v8?.verdict === "confirmed") report.differences.push(f);
      else report.unconfirmed++;
    }
    report.reads = cmp.runs.filter((r) => r.notes?.compare?.includes("read")).length;
  } finally {
    await cmp.close();
  }
  report.elapsedMs = performance.now() - t0;
  return report;
}
