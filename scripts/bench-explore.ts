// Exploration benchmark: time to coverage plateau and to findings, and where
// solver time goes, on a fixed set of targets.
//
//   node scripts/bench-explore.ts [--time S] [--until budget|plateau] [--only substr]
//                                 [--out file.json] [--compare base.json] [--no-refine] [--no-hints]
//                                 [--no-medium] [--no-shape] [--loop-free] [--tests] [--no-resume]
//                                 [--no-mutate] [--seed N] [--search on|off|measure] [--search-ms N]
//                                 [--jsonc] [--workers N]
//
// Each target is explored once (up to --time seconds, or until coverage
// plateaus); coverage over time and when each finding was first hit are
// rebuilt from the runs' timestamps. V8 replay is off: this measures
// exploration only. --tests first seeds each target with the calls the
// repository's passing tests make to it (examples/targets.test.ts); the time
// to run those tests is not counted.
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { captureTests, Session, type CaptureReport, type SolverStats } from "../packages/core/src/index.ts";

const root = fileURLToPath(new URL("..", import.meta.url));

interface Target {
  file: string;
  exportName: string;
}

const TARGETS: Target[] = [
  ["classify.ts", "quote"],
  ["bits.ts", "checksum"],
  ["strings.ts", "parseDuration"],
  ["strings.ts", "formatLog"],
  ["orders.ts", "orderTotal"],
  ["deep.ts", "pipeline"],
  ["text.ts", "parseFlag"],
  ["text.ts", "total"],
  ["text.ts", "strictness"],
  ["node/config.ts", "loadPort"],
  ["tokens.ts", "parseList"],
  ["tokens-mini.ts", "evaluate"],
  ["real/cookie/harness.ts", "parseCookieTarget"],
  ["real/cookie/harness.ts", "parseSetCookieTarget"],
  ["real/cookie/harness.ts", "roundTripCookie"],
  ["real/cookie/harness.ts", "roundTripSetCookie"],
].map(([f, e]) => ({ file: `examples/${f}`, exportName: e! }));

// the jsonc-parser targets, behind --jsonc (slow: they run to the time limit)
if (process.argv.includes("--jsonc")) {
  for (const e of [
    "scanTarget", "commentValueTarget", "stripCommentsTarget", "differentialTarget", "treeTarget",
    "locationTarget", "formatTarget", "modifyPropertyTarget", "modifyItemTarget",
  ]) TARGETS.push({ file: "examples/real/jsonc-parser/harness.ts", exportName: e });
}

export interface TargetResult {
  target: string;
  runs: number;
  elapsedMs: number;
  stopped?: string;
  sidesCovered: number;
  sidesTotal: number;
  /** branch sides executed, on input data or not (absent in older results) */
  edges?: number;
  /** mutated inputs run and kept (absent with --no-mutate) */
  mutation?: { run: number; kept: number };
  /** elapsed ms when coverage last grew */
  plateauMs: number;
  /** finding key -> elapsed ms when first seen */
  findings: Record<string, number>;
  /** [elapsed ms, sides covered] whenever coverage grew */
  curve: [number, number][];
  solver: SolverStats;
  /** frontier items by status when exploration stopped */
  frontier: Record<string, number>;
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function benchTarget(t: Target, timeMs: number, until: "budget" | "plateau", capture?: CaptureReport): Promise<TargetResult> {
  const s = await Session.create({
    file: path.join(root, t.file),
    exportName: t.exportName,
    ledgerDir: mkdtempSync(path.join(os.tmpdir(), "concolic-bench-")),
    replayOnV8: false,
    refine: !process.argv.includes("--no-refine"),
    refineHints: !process.argv.includes("--no-hints"),
    ...(process.argv.includes("--no-medium") ? { mediumTimeoutMs: 0 } : {}),
    shapeGuidance: !process.argv.includes("--no-shape"),
    loopFree: process.argv.includes("--loop-free"),
    ...(process.argv.includes("--no-resume") ? { resume: false } : {}),
    mutate: !process.argv.includes("--no-mutate"),
    mutateSeed: Number(arg("--seed") ?? 1),
    ...(arg("--workers") ? { workers: Number(arg("--workers")) } : {}),
    ...(arg("--search") ? { search: arg("--search") as "on" | "off" | "measure" } : {}),
    ...(arg("--search-ms") ? { searchMs: Number(arg("--search-ms")) } : {}),
  });
  try {
    if (capture) await s.seedFromTests({ capture });
    const rep = await s.explore({ maxRuns: 1_000_000, timeMs, stopWhen: until });
    // coverage over time, rebuilt from the runs in order
    const covered = new Set<string>();
    const curve: [number, number][] = [];
    for (const r of s.runs) {
      const n = covered.size;
      for (const [site, taken] of r.decisions) covered.add(`${site}|${taken}`);
      if (covered.size > n) curve.push([Math.round(r.t), covered.size]);
    }
    const findings: Record<string, number> = {};
    for (const f of s.findings()) {
      const key = `${f.kind}: ${f.message?.replace(/"[^"]*"/g, '"…"').slice(0, 80)}`;
      findings[key] = Math.round(s.runs[f.firstRun]?.t ?? rep.elapsedMs);
    }
    return {
      target: `${t.file}#${t.exportName}`,
      runs: s.runs.length,
      elapsedMs: Math.round(rep.elapsedMs),
      stopped: rep.stopped,
      sidesCovered: rep.coverage.sidesCovered,
      sidesTotal: rep.coverage.sidesTotal,
      edges: s.mutationStats.edges,
      ...(rep.mutation ? { mutation: { run: rep.mutation.run, kept: rep.mutation.kept } } : {}),
      plateauMs: curve.at(-1)?.[0] ?? 0,
      findings,
      curve,
      solver: s.solverStats,
      frontier: rep.frontier,
    };
  } finally {
    await s.close();
  }
}

function fmtMs(ms: number | undefined): string {
  if (ms === undefined) return "—";
  return ms >= 10_000 ? `${(ms / 1000).toFixed(0)}s` : ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${ms}ms`;
}

function summary(r: TargetResult): string {
  const o = r.solver.byOutcome;
  return [
    r.target.padEnd(48),
    `${r.sidesCovered}/${r.sidesTotal}`.padStart(8),
    `plateau ${fmtMs(r.plateauMs)}`.padEnd(14),
    `stop ${fmtMs(r.elapsedMs)} ${r.stopped ?? ""}`.padEnd(18),
    `runs ${r.runs}`.padEnd(10),
    `edges ${r.edges} findings ${Object.keys(r.findings).length}${r.mutation ? ` mutants ${r.mutation.run} kept ${r.mutation.kept}` : ""}`,
    `solver ${fmtMs(Math.round(r.solver.ms))} (${r.solver.calls}: sat ${o.sat.n}, unsat ${o.unsat.n}, unknown ${o.unknown.n} = ${fmtMs(Math.round(o.unknown.ms))})`,
  ].join(" ");
}

/** the refinement pass: queries it settled, sizes, its own time (absent in older results) */
function refinement(r: TargetResult): string {
  const f = r.solver.refine;
  if (!f?.queries) return "";
  const decided = f.decided.sat + f.decided.unsat;
  const stages = Object.entries(f.byStage).map(([k, v]) => `${k} ${v}`).join(", ");
  return [
    " ".repeat(4) + `refined ${Math.round((100 * decided) / f.queries)}% (${decided}/${f.queries}: ${stages})`,
    `assertions ${r.solver.assertsFull}/${r.solver.assertsSliced}/${r.solver.assertsRefined}`,
    `refine ${fmtMs(Math.round(f.ms))}`,
    `lazy rounds [${f.lazyRounds.slice(1).join(" ")}]`,
  ].join("  ");
}

/** branch-distance searches after the solver gave up (absent in older results) */
function searched(r: TargetResult): string {
  const s = r.solver.refine?.search;
  if (!s?.tried) return "";
  const by = Object.entries(r.solver.refine.searchBlockedBy).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${n}`).join(", ");
  return (
    " ".repeat(4) +
    `search: ${s.solved}/${s.tried} solved (stalled ${s.stalled}, budget ${s.budget}, blocked ${s.blocked}${by ? `: ${by}` : ""}), ` +
    `${s.evals} evals in ${fmtMs(Math.round(s.ms))}`
  );
}

/** core lifting and the two retry budgets (absent in older results) */
function retries(r: TargetResult): string {
  const l = r.solver.lifts;
  const p = r.solver.proofs;
  if (!l || (!l.n && !p?.n && !r.solver.deferred)) return "";
  return [
    " ".repeat(4) + `lifts ${l.proven}/${l.n} proven in ${fmtMs(Math.round(l.ms))}, ${r.solver.cacheHits.lift} skipped`,
    ...(p ? [`proofs ${p.proven}/${p.n} in ${fmtMs(Math.round(p.ms))}`] : []),
    `deferred ${r.solver.deferred}, again ${r.solver.deferredAgain}`,
  ].join("  ");
}

/** queries without loops, if any were made (absent in older results) */
function loops(s: SolverStats["loopFree"] | undefined): string {
  return s?.tried ? `loop-free: ${s.tried} (sat ${s.sat}, reached ${s.reached}, proofs ${s.proofs})` : "";
}

/** totals over targets, and the "?" ops that would pay most to model */
function totals(results: TargetResult[]): string {
  const sum = (f: (r: TargetResult) => number) => results.reduce((n, r) => n + f(r), 0);
  const o = (k: "sat" | "unsat" | "unknown") => sum((r) => r.solver.byOutcome[k].n);
  const lines = [
    `total: ${sum((r) => r.sidesCovered)} sides, solver calls ${sum((r) => r.solver.calls)}, solver ${fmtMs(Math.round(sum((r) => r.solver.ms)))}, ` +
      `unsat share ${Math.round((100 * o("unsat")) / Math.max(1, o("sat") + o("unsat") + o("unknown")))}%, ` +
      `time to plateau ${fmtMs(sum((r) => r.plateauMs))}`,
  ];
  const queries = sum((r) => r.solver.refine?.queries ?? 0);
  if (queries) {
    const ops = new Map<string, number>();
    for (const r of results) for (const [k, n] of Object.entries(r.solver.refine.unknownByOp)) ops.set(k, (ops.get(k) ?? 0) + n);
    const stages = ["refine", "relate", "abstract", "guess", "lazy", "repair", "fallback", "search"] as const;
    const stage = (k: (typeof stages)[number]) => `${k} ${sum((r) => r.solver.refine.byStage[k] ?? 0)}`;
    lines.push(
      `refinement: ${queries} queries (${stages.map(stage).join(", ")}), ` +
        `${fmtMs(Math.round(sum((r) => r.solver.refine.ms)))} in the pass`,
      `"?" atoms entailed: ${sum((r) => r.solver.refine?.atomsEntailed ?? 0)}, ` +
        `guesses ${(["witness", "implied", "cached"] as const).map((k) => `${k} ${sum((r) => r.solver.refine?.candidateHits[k] ?? 0)}`).join(", ")}`,
      `"?" atoms by op: ${[...ops].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([k, n]) => `${k} ${n}`).join(", ")}`,
    );
  }
  const tried = sum((r) => r.solver.refine?.search?.tried ?? 0);
  if (tried) {
    const ops = new Map<string, number>();
    for (const r of results) for (const [k, n] of Object.entries(r.solver.refine.searchBlockedBy ?? {})) ops.set(k, (ops.get(k) ?? 0) + n);
    const f = (k: "solved" | "stalled" | "budget" | "blocked" | "ms") => sum((r) => r.solver.refine?.search?.[k] ?? 0);
    lines.push(
      `search: ${f("solved")}/${tried} solved, stalled ${f("stalled")}, budget ${f("budget")}, blocked ${f("blocked")} ` +
        `(${[...ops].sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${n}`).join(", ")}), ${fmtMs(Math.round(f("ms")))}`,
    );
  }
  const free = results.reduce<SolverStats["loopFree"] | undefined>((sum, r) => {
    const x = r.solver.loopFree;
    if (!x) return sum;
    if (!sum) return { ...x };
    for (const f of ["tried", "sat", "reached", "proofs"] as const) sum[f] += x[f];
    return sum;
  }, undefined);
  if (loops(free)) lines.push(loops(free));
  return lines.join("\n");
}

function compare(base: TargetResult[], cur: TargetResult[]): void {
  const byName = new Map(base.map((r) => [r.target, r]));
  console.log("\ntarget                                           coverage    plateau          stop              solver calls      findings (first seen)");
  for (const r of cur) {
    const b = byName.get(r.target);
    if (!b) continue;
    const pct = (a: number, x: number) => (x ? `${a < x ? "" : "+"}${Math.round(((a - x) / x) * 100)}%` : "");
    const keys = new Set([...Object.keys(b.findings), ...Object.keys(r.findings)]);
    const fs = [...keys].map((k) => `${fmtMs(b.findings[k])}→${fmtMs(r.findings[k])}`).join(" ");
    console.log(
      [
        r.target.padEnd(48),
        `${b.sidesCovered}→${r.sidesCovered}`.padEnd(11),
        `${fmtMs(b.plateauMs)}→${fmtMs(r.plateauMs)} ${pct(r.plateauMs, b.plateauMs)}`.padEnd(16),
        `${fmtMs(b.elapsedMs)}→${fmtMs(r.elapsedMs)}`.padEnd(17),
        `${b.solver.calls}→${r.solver.calls}`.padEnd(17),
        fs,
      ].join(" "),
    );
  }
}

const timeMs = Number(arg("--time") ?? 30) * 1000;
const until = (arg("--until") ?? "budget") as "budget" | "plateau";
const only = arg("--only");
const out = arg("--out");
const base = arg("--compare");
const results: TargetResult[] = [];
const chosen = TARGETS.filter((t) => !only || only.split(",").some((o) => `${t.file}#${t.exportName}`.includes(o)));
const capture = process.argv.includes("--tests")
  ? await captureTests({ root, targets: chosen.map((t) => ({ ...t, file: path.join(root, t.file) })), runner: "vitest" })
  : undefined;
if (capture) console.log(`tests: ${capture.targets.reduce((n, t) => n + t.calls.length, 0)} calls captured in ${fmtMs(Math.round(capture.ms))}`);
for (const t of chosen) {
  const r = await benchTarget(t, timeMs, until, capture);
  results.push(r);
  console.log(summary(r));
  if (refinement(r)) console.log(refinement(r));
  if (retries(r)) console.log(retries(r));
  if (searched(r)) console.log(searched(r));
  if (loops(r.solver.loopFree)) console.log(" ".repeat(4) + loops(r.solver.loopFree));
}
console.log(totals(results));
if (out) writeFileSync(out, JSON.stringify(results, null, 1));
if (base) {
  const before = JSON.parse(readFileSync(base, "utf8")) as TargetResult[];
  console.log(`\nbefore ${totals(before.filter((b) => results.some((r) => r.target === b.target)))}`);
  compare(before, results);
}
