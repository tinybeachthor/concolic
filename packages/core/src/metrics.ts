// Prometheus metrics for exploration runs, one registry per process.
//
// Series are labeled by target ("file#export") and never by branch site or
// message, so their number stays small. Gauges are computed when scraped,
// from the sessions that are open at that time.
import { writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import client from "prom-client";

export const registry = new client.Registry();

const counter = (name: string, help: string, labelNames: string[]) =>
  new client.Counter({ name, help, labelNames, registers: [registry] });
const histogram = (name: string, help: string, labelNames: string[], buckets: number[]) =>
  new client.Histogram({ name, help, labelNames, buckets, registers: [registry] });

const SECONDS = [0.0005, 0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];

export const metrics = {
  runs: counter("concolic_runs_total", "Target runs, by outcome and by fresh or resumed start.", ["target", "status", "mode"]),
  runSeconds: histogram("concolic_run_duration_seconds", "Duration of one run (fork to exit).", ["target", "mode"], SECONDS),
  queries: counter(
    "concolic_solver_queries_total",
    "Solver checks made by sessions, by the answering solver, outcome and value tier.",
    ["target", "solver", "outcome", "tier"],
  ),
  querySeconds: histogram(
    "concolic_solver_query_duration_seconds",
    "Duration of one check on one solver process (aborted = cancelled by a faster solver).",
    ["solver", "outcome"],
    SECONDS,
  ),
  queryAssertions: histogram(
    "concolic_query_assertions",
    "Path constraints per query: before slicing (full), after it (sliced), and after refinement (refined).",
    ["target", "stage"],
    [1, 2, 4, 8, 16, 32, 64, 128, 256],
  ),
  cacheHits: counter("concolic_solver_cache_hits_total", "Queries answered without a solver.", ["target", "kind"]),
  deferred: counter(
    "concolic_deferred_items_total",
    "Frontier items put off for a larger budget, by the budget that gave up (quick, medium).",
    ["target", "budget"],
  ),
  watchdogRestarts: counter("concolic_solver_watchdog_restarts_total", "Solver processes restarted at their wall-clock bound (past their resource limit, or without one).", ["solver"]),
  portfolioWins: counter("concolic_portfolio_wins_total", "Decisive answers per solver in a portfolio race.", ["solver"]),
  findings: counter("concolic_findings_total", "Distinct findings first seen in this process.", ["target", "kind"]),
  seeds: counter("concolic_seeds_total", "Seed inputs from tests and schemas (result: run, skipped, mismatch).", ["target", "kind", "result"]),
  seedAnswers: counter("concolic_seed_answers_total", "Queries answered with a seed's values, no solver call.", ["target"]),
  captureSeconds: histogram("concolic_test_capture_duration_seconds", "Running a project's tests to capture calls.", ["target"], [0.5, 1, 2.5, 5, 10, 30, 60, 120]),
  v8Replays: counter("concolic_v8_replays_total", "Findings replayed on Node (V8), by verdict.", ["target", "verdict"]),
  resumes: counter("concolic_resume_total", "Resume attempts from suspended states, by result.", ["target", "result"]),
  unmodeled: counter("concolic_unmodeled_events_total", "Symbolic data lost to unmodeled operations.", ["target", "kind"]),
  mutants: counter("concolic_mutants_total", "Mutated inputs run, by whether they did something new and were run again traced.", ["target", "result"]),
  optimistic: counter(
    "concolic_optimistic_queries_total",
    "Queries for a flipped branch alone, after the full query was unsat or gave up (result: sat, unsat, scope, unknown, error).",
    ["target", "result"],
  ),
  loopFree: counter(
    "concolic_loop_free_queries_total",
    "Queries without the conditions of the loops on the path, after the full query failed.",
    ["target", "result"],
  ),
  loopFreeReached: counter("concolic_loop_free_reached_total", "Runs of loop-free models that took the wanted side.", ["target"]),
  concretized: counter("concolic_concretized_queries_total", "Queries retried or sent with variables pinned to current values.", ["target", "reason"]),
  refineDecided: counter("concolic_refine_decided_total", "Queries the refinement pass answered with no solver call.", ["target", "outcome"]),
  refineResolved: counter(
    "concolic_refine_resolved_total",
    "Queries by the stage of the refinement loop that resolved them (refine, relate, abstract, guess, lazy, repair, fallback).",
    ["target", "stage", "outcome"],
  ),
  refineSeconds: histogram(
    "concolic_refine_duration_seconds",
    "Time spent in the refinement pass for one query, solver calls excluded.",
    ["target"],
    [0.00001, 0.000025, 0.00005, 0.0001, 0.00025, ...SECONDS.slice(0, 9)],
  ),
  refineLazyRounds: histogram("concolic_refine_lazy_rounds", "Solver rounds of one lazy solve.", ["target"], [1, 2, 3, 4, 6, 8]),
  refineAtoms: counter("concolic_refine_atoms_total", "Path atoms by whether the refinement domains capture them.", ["target", "class"]),
  refineUnknownAtoms: counter("concolic_refine_unknown_atoms_total", "Atoms left to the solver, by root op.", ["target", "op"]),
  refineStaticVars: counter("concolic_refine_static_vars_total", "Variables solved by a witness and removed from queries.", ["target"]),
  refineWitnessFailures: counter("concolic_refine_witness_failures_total", "Static variables sent to the solver: no witness found.", ["target"]),
  refineAtomsDropped: counter("concolic_refine_atoms_dropped_total", "Atoms removed because other atoms entail them.", ["target"]),
  refineAtomsEntailed: counter("concolic_refine_atoms_entailed_total", "\"?\" atoms removed because precise atoms entail them.", ["target"]),
  refineAtomsWithheld: counter("concolic_refine_atoms_withheld_total", "Precise atoms the lazy stage never sent to the solver.", ["target"]),
  refineEvalInconclusive: counter(
    "concolic_refine_eval_inconclusive_total",
    "Candidate checks the evaluator could not decide, by the op that stopped it.",
    ["target", "op"],
  ),
  exploreSeconds: histogram(
    "concolic_explore_duration_seconds",
    "Duration of one explore() call.",
    ["target"],
    [0.1, 0.5, 1, 2.5, 5, 10, 30, 60, 120, 300, 600],
  ),
};

/** what a live session reports to the gauges */
export interface GaugeSource {
  target: string;
  gauges(): {
    sidesCovered: number;
    sidesTotal: number;
    frontier: Record<string, number>;
    liveStates: number;
    solverMsByFate: { covered: number; uncovered: number };
    concretizedVars: number;
  };
}

const sources = new Set<GaugeSource>();

export function trackSession(s: GaugeSource): void {
  sources.add(s);
}

export function untrackSession(s: GaugeSource): void {
  sources.delete(s);
}

new client.Gauge({
  name: "concolic_branch_sides",
  help: "Branch sides of open sessions: covered and total.",
  labelNames: ["target", "state"],
  registers: [registry],
  collect() {
    this.reset();
    for (const s of sources) {
      const g = s.gauges();
      this.set({ target: s.target, state: "covered" }, g.sidesCovered);
      this.set({ target: s.target, state: "total" }, g.sidesTotal);
    }
  },
});

new client.Gauge({
  name: "concolic_frontier_items",
  help: "Frontier items of open sessions, by status.",
  labelNames: ["target", "status"],
  registers: [registry],
  collect() {
    this.reset();
    for (const s of sources) {
      for (const [status, n] of Object.entries(s.gauges().frontier)) this.set({ target: s.target, status }, n);
    }
  },
});

new client.Gauge({
  name: "concolic_side_solver_seconds",
  help: "Solver time spent on frontier items of open sessions, by whether any run has taken the side they aim for.",
  labelNames: ["target", "fate"],
  registers: [registry],
  collect() {
    this.reset();
    for (const s of sources) {
      const f = s.gauges().solverMsByFate;
      this.set({ target: s.target, fate: "covered" }, f.covered / 1000);
      this.set({ target: s.target, fate: "uncovered" }, f.uncovered / 1000);
    }
  },
});

new client.Gauge({
  name: "concolic_live_states",
  help: "Suspended states kept for resuming.",
  labelNames: ["target"],
  registers: [registry],
  collect() {
    this.reset();
    for (const s of sources) this.set({ target: s.target }, s.gauges().liveStates);
  },
});

new client.Gauge({
  name: "concolic_concretized_vars",
  help: "Inputs currently run concrete because they do not reach the focus.",
  labelNames: ["target"],
  registers: [registry],
  collect() {
    this.reset();
    for (const s of sources) this.set({ target: s.target }, s.gauges().concretizedVars);
  },
});

/** the exposition text of every metric */
export function metricsText(): Promise<string> {
  return registry.metrics();
}

/** writes the exposition text (e.g. for a CI artifact or a textfile collector) */
export async function writeMetricsFile(file: string): Promise<void> {
  await writeFile(file, await metricsText());
}

/** serves GET /metrics on `port` (0 picks a free port) */
export function serveMetrics(port: number, host = "127.0.0.1"): Promise<Server> {
  const server = createServer((req, res) => {
    if (req.url !== "/metrics") {
      res.writeHead(404).end();
      return;
    }
    metricsText().then(
      (text) => res.writeHead(200, { "Content-Type": registry.contentType }).end(text),
      (e: Error) => res.writeHead(500).end(String(e.message)),
    );
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => resolve(server));
  });
}

/** pushes all metrics to a Prometheus Pushgateway under `job` */
export async function pushMetrics(gatewayUrl: string, job: string): Promise<void> {
  const url = `${gatewayUrl.replace(/\/$/, "")}/metrics/job/${encodeURIComponent(job)}`;
  const res = await fetch(url, { method: "PUT", body: await metricsText(), headers: { "Content-Type": registry.contentType } });
  if (!res.ok) throw new Error(`pushgateway: ${res.status} ${await res.text()}`);
}
