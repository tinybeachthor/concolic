// Exploration benchmark: time to coverage plateau and to findings, and where
// solver time goes, on a fixed set of targets.
//
//   node scripts/bench-explore.ts [--time S] [--until budget|plateau] [--only substr]
//                                 [--out file.json] [--compare base.json] [--no-refine] [--no-hints]
//                                 [--no-medium] [--no-shape] [--loop-free] [--tests] [--no-resume]
//                                 [--no-mutate] [--seed N] [--focus file:start-end] [--jsonc] [--no-hard-pass] [--hard-patience K]
//                                 [--search on|off|measure] [--search-ms N] [--workers N]
//
// Each target is explored once (up to --time seconds, or until coverage
// plateaus); coverage over time and when each finding was first hit are
// rebuilt from the runs' timestamps. V8 replay is off: this measures
// exploration only. --tests first seeds each target with the calls the
// repository's passing tests make to it (examples/targets.test.ts); the time
// to run those tests is not counted.
//
// Phase 0 of plans/abstract-execution.md is measured here: how much solver
// time goes to branch sides no run ever takes (the ceiling for proving sides
// unreachable), and, with --focus (applied to every chosen target, so use it
// with --only), how much goes to items whose runs never advanced the focus
// region (the ceiling for pruning by necessary conditions).
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { captureTests, PHASES, Session, type CaptureReport, type SideCost, type SolverStats, type Stage } from "../packages/core/src/index.ts";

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

/** examples/real/jsonc-parser, added with --jsonc (kept apart so default runs stay comparable) */
const JSONC: Target[] = [
  "scanTarget",
  "commentValueTarget",
  "stripCommentsTarget",
  "differentialTarget",
  "treeTarget",
  "locationTarget",
  "formatTarget",
  "modifyPropertyTarget",
  "modifyItemTarget",
].map((e) => ({ file: "examples/real/jsonc-parser/harness.ts", exportName: e }));

export interface TargetResult {
  target: string;
  runs: number;
  elapsedMs: number;
  /** CPU time of this process (user + system, not the solvers') while the target ran (absent in older results) */
  cpuMs?: number;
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
  /** the finding first seen last: when, and the solver time spent until then */
  lastFinding?: { t: number; solverMs: number };
  /** [elapsed ms, sides covered] whenever coverage grew */
  curve: [number, number][];
  solver: SolverStats;
  /** frontier items by status when exploration stopped */
  frontier: Record<string, number>;
  /** where solver time went (absent in older results) */
  phase0?: Phase0;
  /** items the quick budget gave up on: how they ended, and the solver ms they cost */
  deferred?: Record<string, { items: number; ms: number }>;
}

/** solver time by what became of the side an item aimed for (see Session#sideCosts) */
export interface Phase0 {
  /** solver ms of all checks, and the part charged to frontier items */
  solverMs: number;
  chargedMs: number;
  /** charged ms on sides no run took by the end, and on sides some run took */
  uncoveredMs: number;
  coveredMs: number;
  /** of those, the checks that gave no model (absent in older results) */
  noUncoveredMs?: number;
  noCoveredMs?: number;
  /** items and charged ms by the status each ended in */
  byStatus: Record<string, { items: number; ms: number }>;
  /** the costliest sides that stayed uncovered */
  topUncovered: { side: string; ms: number; items: number; statuses: SideCost["statuses"] }[];
  /** with a focus: charged ms on items whose runs added nothing to the focus region */
  focus?: { region: string; sides: number; covered: number; chargedMs: number; wastedMs: number; wastedItems: number; items: number };
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const focusSpec = arg("--focus");

/** "file:start-end" -> a focus, the file relative to the repository root */
function parseFocus(spec: string): { file: string; startLine: number; endLine: number } {
  const m = /^(.+):(\d+)-(\d+)$/.exec(spec);
  if (!m) throw new Error(`--focus: expected file:start-end, got ${spec}`);
  return { file: path.join(root, m[1]!), startLine: Number(m[2]), endLine: Number(m[3]) };
}

function phase0(s: Session): Phase0 {
  const sides = s.sideCosts();
  const sum = (f: (c: SideCost) => boolean) => sides.filter(f).reduce((n, c) => n + c.ms, 0);
  const sumNo = (covered: boolean) => sides.filter((c) => c.covered === covered).reduce((n, c) => n + c.noMs, 0);
  const byStatus: Phase0["byStatus"] = {};
  for (const it of s.items) {
    const e = (byStatus[it.status] ??= { items: 0, ms: 0 });
    e.items++;
    e.ms += s.itemCosts.get(it.id)?.ms ?? 0;
  }
  const out: Phase0 = {
    solverMs: s.solverStats.ms,
    chargedMs: sum(() => true),
    uncoveredMs: sum((c) => !c.covered),
    coveredMs: sum((c) => c.covered),
    noUncoveredMs: sumNo(false),
    noCoveredMs: sumNo(true),
    byStatus,
    topUncovered: sides
      .filter((c) => !c.covered)
      .slice(0, 8)
      .map((c) => ({
        side: `${c.source ? `${path.relative(root, c.source.file)}:${c.source.line}` : c.site}|${c.dir}`,
        ms: c.ms,
        items: c.items,
        statuses: c.statuses,
      })),
  };
  const f = s.focus;
  if (f) {
    const inFocus = new Set<string>();
    for (const [site, info] of s.sites) {
      if (info.source?.file === f.file && info.source.line >= f.startLine && info.source.line <= f.endLine) inFocus.add(site);
    }
    // an item is useful if a run solved for it took a focus side no earlier run had
    const seen = new Set<string>();
    const useful = new Set<number>();
    for (const r of s.runs) {
      let adds = false;
      for (const [site, taken] of r.decisions) {
        if (inFocus.has(site) && !seen.has(`${site}|${taken}`)) {
          seen.add(`${site}|${taken}`);
          adds = true;
        }
      }
      if (adds && r.forItem !== undefined) useful.add(r.forItem);
    }
    let chargedMs = 0;
    let wastedMs = 0;
    let wastedItems = 0;
    let items = 0;
    for (const [id, c] of s.itemCosts) {
      items++;
      chargedMs += c.ms;
      if (!useful.has(id)) {
        wastedMs += c.ms;
        wastedItems++;
      }
    }
    out.focus = { region: `${path.relative(root, f.file)}:${f.startLine}-${f.endLine}`, sides: inFocus.size * 2, covered: seen.size, chargedMs, wastedMs, wastedItems, items };
  }
  return out;
}

async function benchTarget(t: Target, timeMs: number, until: "budget" | "plateau", capture?: CaptureReport): Promise<TargetResult> {
  const cpu0 = process.cpuUsage();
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
    if (focusSpec) s.setFocus(parseFocus(focusSpec));
    if (capture) await s.seedFromTests({ capture });
    const rep = await s.explore({ maxRuns: 1_000_000, timeMs, stopWhen: until, ...(process.argv.includes("--no-hard-pass") ? { hardPass: false } : {}), ...(arg("--hard-patience") ? { hardPassPatience: Number(arg("--hard-patience")) } : {}) });
    // coverage over time, rebuilt from the runs in order
    const covered = new Set<string>();
    const curve: [number, number][] = [];
    for (const r of s.runs) {
      const n = covered.size;
      for (const [site, taken] of r.decisions) covered.add(`${site}|${taken}`);
      if (covered.size > n) curve.push([Math.round(r.t), covered.size]);
    }
    const findings: Record<string, number> = {};
    let lastFinding: TargetResult["lastFinding"];
    for (const f of s.findings()) {
      const run = s.runs[f.firstRun];
      if (run && run.t >= (lastFinding?.t ?? 0)) lastFinding = { t: Math.round(run.t), solverMs: Math.round(run.solverMs) };
      const key = `${f.kind}: ${f.message?.replace(/"[^"]*"/g, '"…"').slice(0, 80)}`;
      findings[key] = Math.round(s.runs[f.firstRun]?.t ?? rep.elapsedMs);
    }
    return {
      target: `${t.file}#${t.exportName}`,
      runs: s.runs.length,
      elapsedMs: Math.round(rep.elapsedMs),
      cpuMs: Math.round(((u) => u.user + u.system)(process.cpuUsage(cpu0)) / 1000),
      stopped: rep.stopped,
      sidesCovered: rep.coverage.sidesCovered,
      sidesTotal: rep.coverage.sidesTotal,
      edges: s.mutationStats.edges,
      ...(rep.mutation ? { mutation: { run: rep.mutation.run, kept: rep.mutation.kept } } : {}),
      plateauMs: curve.at(-1)?.[0] ?? 0,
      findings,
      lastFinding,
      curve,
      solver: s.solverStats,
      frontier: rep.frontier,
      phase0: phase0(s),
      deferred: (() => {
        const out: Record<string, { items: number; ms: number }> = {};
        for (const id of s.everDeferred) {
          const it = s.items[id]!;
          const e = (out[it.status] ??= { items: 0, ms: 0 });
          e.items++;
          e.ms += s.itemCosts.get(id)?.ms ?? 0;
        }
        return out;
      })(),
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
  ].join("  ") + (f.phaseMs ? `\n${" ".repeat(4)}pass by phase: ${passBy(f.phaseMs)}; by ending stage: ${passBy(f.stageMs)}` : "");
}

/** time by phase or stage, largest first, zeros left out */
function passBy(ms: Record<string, number>): string {
  return Object.entries(ms)
    .filter(([, v]) => v >= 0.5)
    .sort((a, b) => b[1] - a[1])
    .map(([k, v]) => `${k} ${fmtMs(Math.round(v))}`)
    .join(", ");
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

/** where solver time went: the ceilings for phase 0 of plans/abstract-execution.md */
function phase0Lines(r: TargetResult): string[] {
  const p = r.phase0;
  if (!p) return [];
  const pct = (a: number, b: number) => `${Math.round((100 * a) / Math.max(1, b))}%`;
  const status = Object.entries(p.byStatus)
    .filter(([, v]) => v.ms > 0)
    .map(([k, v]) => `${k} ${v.items} (${fmtMs(Math.round(v.ms))})`)
    .join(", ");
  const lines = [
    " ".repeat(4) +
      `solver on uncovered sides ${fmtMs(Math.round(p.uncoveredMs))} of ${fmtMs(Math.round(p.chargedMs))} charged (${pct(p.uncoveredMs, p.chargedMs)}), ` +
      `${pct(p.uncoveredMs, r.plateauMs)} of time to plateau; by status: ${status || "—"}`,
  ];
  for (const t of p.topUncovered.slice(0, 3)) {
    lines.push(" ".repeat(8) + `${t.side} ${fmtMs(Math.round(t.ms))} ${t.items} item(s) ${JSON.stringify(t.statuses)}`);
  }
  if (p.focus) {
    const f = p.focus;
    lines.push(
      " ".repeat(4) +
        `focus ${f.region}: ${f.covered}/${f.sides} sides, ${f.wastedItems}/${f.items} items never advanced it, ` +
        `${fmtMs(Math.round(f.wastedMs))} of ${fmtMs(Math.round(f.chargedMs))} charged (${pct(f.wastedMs, f.chargedMs)}), ${pct(f.wastedMs, r.plateauMs)} of time to plateau`,
    );
  }
  return lines;
}

/** checks made only to turn "no model found" into a proof */
const PROOF_TIERS = ["prove", "lift", "unbounded"];

function byTier(tiers: SolverStats["byTier"]): string {
  return Object.entries(tiers)
    .sort((a, b) => b[1].ms - a[1].ms)
    .map(([k, v]) => `${k} ${fmtMs(Math.round(v.ms))} (${v.sat}/${v.n} sat)`)
    .join(", ");
}

/** what exactness costs: the solver time that answers nothing with a model */
function exactness(results: TargetResult[]): string {
  const rs = results.filter((r) => r.solver.byTier);
  if (!rs.length) return "";
  const sum = (f: (r: TargetResult) => number) => rs.reduce((n, r) => n + f(r), 0);
  const solver = sum((r) => r.solver.ms);
  const elapsed = sum((r) => r.elapsedMs);
  const plateau = sum((r) => r.plateauMs);
  const proofs = sum((r) => PROOF_TIERS.reduce((n, k) => n + (r.solver.byTier[k]?.ms ?? 0), 0));
  const un = sum((r) => r.phase0?.noUncoveredMs ?? 0);
  const cov = sum((r) => r.phase0?.noCoveredMs ?? 0);
  const pct = (a: number, b: number) => `${Math.round((100 * a) / Math.max(1, b))}%`;
  const last = rs.filter((r) => r.lastFinding);
  return [
    `no model: ${fmtMs(Math.round(un))} on never-covered sides (${pct(un, elapsed)} of elapsed, ${pct(un, plateau)} of time to plateau), ` +
      `${fmtMs(Math.round(cov))} on covered ones`,
    `proof-only checks ${fmtMs(Math.round(proofs))} = ${pct(proofs, solver)} of solver, ${pct(proofs, elapsed)} of elapsed`,
    `solver before the last finding ${fmtMs(Math.round(last.reduce((n, r) => n + r.lastFinding!.solverMs, 0)))} of ` +
      `${fmtMs(Math.round(last.reduce((n, r) => n + r.solver.ms, 0)))} (${last.length} targets with findings)`,
  ].join("; ");
}

/** totals over targets, and the "?" ops that would pay most to model */
function totals(results: TargetResult[]): string {
  const sum = (f: (r: TargetResult) => number) => results.reduce((n, r) => n + f(r), 0);
  const o = (k: "sat" | "unsat" | "unknown") => sum((r) => r.solver.byOutcome[k].n);
  const lines = [
    `total: ${sum((r) => r.sidesCovered)} sides, solver calls ${sum((r) => r.solver.calls)}, solver ${fmtMs(Math.round(sum((r) => r.solver.ms)))}, ` +
      `unsat share ${Math.round((100 * o("unsat")) / Math.max(1, o("sat") + o("unsat") + o("unknown")))}%, ` +
      `time to plateau ${fmtMs(sum((r) => r.plateauMs))}, node CPU ${fmtMs(sum((r) => r.cpuMs ?? 0))}`,
  ];
  const queries = sum((r) => r.solver.refine?.queries ?? 0);
  if (queries) {
    const ops = new Map<string, number>();
    for (const r of results) for (const [k, n] of Object.entries(r.solver.refine.unknownByOp)) ops.set(k, (ops.get(k) ?? 0) + n);
    const stages = ["refine", "relate", "abstract", "guess", "lazy", "repair", "fallback", "search"] as const;
    const stage = (k: (typeof stages)[number]) => `${k} ${sum((r) => r.solver.refine.byStage[k] ?? 0)}`;
    lines.push(
      `refinement: ${queries} queries (${stages.map(stage).join(", ")}), ` +
        `${fmtMs(Math.round(sum((r) => r.solver.refine.ms)))} in the pass (solver calls excluded; ${fmtMs(Math.round(sum((r) => r.solver.ms)))} in them, ${fmtMs(sum((r) => r.elapsedMs))} elapsed)`,
      ...(results.every((r) => r.solver.refine?.phaseMs)
        ? [
            `pass by phase: ${passBy(Object.fromEntries(PHASES.map((k) => [k, sum((r) => r.solver.refine.phaseMs[k])])))}`,
            `pass by the stage a query ended in: ${passBy(Object.fromEntries(Object.keys(results[0]!.solver.refine.stageMs).map((k) => [k, sum((r) => r.solver.refine.stageMs[k as Stage])])))}`,
          ]
        : []),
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
  const ps = results.filter((r) => r.phase0);
  if (ps.length) {
    const un = ps.reduce((n, r) => n + r.phase0!.uncoveredMs, 0);
    const charged = ps.reduce((n, r) => n + r.phase0!.chargedMs, 0);
    const plateau = ps.reduce((n, r) => n + r.plateauMs, 0);
    const el = ps.reduce((n, r) => n + r.elapsedMs, 0);
    lines.push(
      `phase 0, §4.1 ceiling: solver on never-covered sides ${fmtMs(Math.round(un))} of ${fmtMs(Math.round(charged))} charged; ` +
        `${Math.round((100 * un) / Math.max(1, plateau))}% of time to plateau, ${Math.round((100 * un) / Math.max(1, el))}% of elapsed (go at 15%)`,
    );
    const fs = ps.filter((r) => r.phase0!.focus);
    if (fs.length) {
      const w = fs.reduce((n, r) => n + r.phase0!.focus!.wastedMs, 0);
      lines.push(
        `phase 0, §4.2 ceiling: solver on items that never advanced the focus ${fmtMs(Math.round(w))}; ` +
          `${Math.round((100 * w) / Math.max(1, fs.reduce((n, r) => n + r.plateauMs, 0)))}% of time to plateau (go at 15%)`,
      );
    }
  }
  const tiers: SolverStats["byTier"] = {};
  for (const r of results) {
    for (const [k, v] of Object.entries(r.solver.byTier ?? {})) {
      const t = (tiers[k] ??= { n: 0, ms: 0, sat: 0 });
      t.n += v.n;
      t.ms += v.ms;
      t.sat += v.sat;
    }
  }
  if (Object.keys(tiers).length) {
    lines.push(`by tier: ${byTier(tiers)}`);
    lines.push(`all: ${exactness(results)}`);
    // a target stopped by the time budget has no time to plateau to compare with
    const bound = results.filter((r) => r.stopped === "time");
    if (bound.length) {
      lines.push(`finished (${results.length - bound.length}): ${exactness(results.filter((r) => r.stopped !== "time"))}`);
      lines.push(`budget-bound (${bound.map((r) => r.target.split("#")[1]).join(", ")}): ${exactness(bound)}`);
    }
  }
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
const chosen = [...TARGETS, ...(process.argv.includes("--jsonc") ? JSONC : [])].filter((t) => !only || only.split(",").some((o) => `${t.file}#${t.exportName}`.includes(o)));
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
  for (const l of phase0Lines(r)) console.log(l);
  if (r.solver.calls) console.log(" ".repeat(4) + `by tier: ${byTier(r.solver.byTier)}`);
  if (r.solver.calls) console.log(" ".repeat(4) + exactness([r]));
  if (r.deferred && Object.keys(r.deferred).length) {
    console.log(" ".repeat(4) + "deferred, then: " + Object.entries(r.deferred).map(([k, v]) => `${k} ${v.items} (${fmtMs(Math.round(v.ms))})`).join(", "));
  }
}
console.log(totals(results));
if (out) writeFileSync(out, JSON.stringify(results, null, 1));
if (base) {
  const before = JSON.parse(readFileSync(base, "utf8")) as TargetResult[];
  console.log(`\nbefore ${totals(before.filter((b) => results.some((r) => r.target === b.target)))}`);
  compare(before, results);
}
