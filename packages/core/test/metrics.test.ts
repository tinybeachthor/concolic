import { mkdtempSync, readFileSync } from "node:fs";
import nodePath from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { metricsText, serveMetrics, Session } from "../src/index.ts";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const tmp = () => mkdtempSync(nodePath.join(tmpdir(), "concolic-"));

/** sum of the samples of `name` whose labels include `match` */
function sample(text: string, name: string, match: Record<string, string> = {}): number {
  let sum = 0;
  for (const line of text.split("\n")) {
    const m = /^([a-z_]+)(?:\{(.*)\})? (\S+)$/.exec(line);
    if (!m || m[1] !== name) continue;
    const labels = Object.fromEntries([...(m[2] ?? "").matchAll(/(\w+)="([^"]*)"/g)].map((x) => [x[1], x[2]]));
    if (Object.entries(match).every(([k, v]) => labels[k] === v)) sum += Number(m[3]);
  }
  return sum;
}

describe("metrics", () => {
  it("agree with the explore report, in the file and on /metrics", async () => {
    const file = nodePath.join(tmp(), "metrics.prom");
    const s = await Session.create({
      file: nodePath.join(root, "examples/classify.ts"),
      exportName: "quote",
      ledgerDir: tmp(),
      metricsFile: file,
      replayOnV8: false,
    });
    const target = s.target;
    const before = await metricsText();
    try {
      const rep = await s.explore({ maxRuns: 200 });
      const text = readFileSync(file, "utf8");
      const t = { target };
      // the seed run is part of the explore call
      expect(sample(text, "concolic_runs_total", t) - sample(before, "concolic_runs_total", t)).toBe(rep.runs);
      expect(sample(text, "concolic_solver_queries_total", t) - sample(before, "concolic_solver_queries_total", t)).toBe(rep.solver.calls);
      expect(sample(text, "concolic_findings_total", t)).toBe(s.findings().length);
      expect(sample(text, "concolic_branch_sides", { target, state: "covered" })).toBe(rep.coverage.sidesCovered);
      expect(sample(text, "concolic_branch_sides", { target, state: "total" })).toBe(rep.coverage.sidesTotal);
      expect(sample(text, "concolic_solver_query_duration_seconds_count")).toBeGreaterThan(0);
      expect(sample(text, "concolic_explore_duration_seconds_count", t)).toBe(1);

      // solver time is charged to the items it was spent for, by side
      const costs = s.sideCosts();
      const charged = costs.reduce((n, c) => n + c.ms, 0);
      expect(charged).toBeGreaterThan(0);
      expect(charged).toBeLessThanOrEqual(s.solverStats.ms + 1e-6);
      expect(costs.reduce((n, c) => n + c.calls, 0)).toBeLessThanOrEqual(s.solverStats.calls);
      const fate = (f: string) => sample(text, "concolic_side_solver_seconds", { target, fate: f });
      expect(fate("covered") + fate("uncovered")).toBeCloseTo(charged / 1000, 6);

      // the refinement pass: every query is resolved by exactly one stage
      const f = rep.solver.refine;
      const since = (name: string, match: Record<string, string> = {}) =>
        sample(text, name, { ...t, ...match }) - sample(before, name, { ...t, ...match });
      expect(f.queries).toBeGreaterThan(0);
      expect(Object.values(f.byStage).reduce((a, b) => a + b, 0)).toBe(f.queries);
      expect(f.decided.sat + f.decided.unsat).toBe(f.byStage.refine + f.byStage.relate + f.byStage.abstract + f.byStage.guess);
      expect(since("concolic_refine_resolved_total")).toBe(f.queries);
      for (const stage of Object.keys(f.byStage) as (keyof typeof f.byStage)[]) {
        expect(since("concolic_refine_resolved_total", { stage })).toBe(f.byStage[stage]);
      }
      for (const outcome of ["sat", "unsat"] as const) {
        expect(since("concolic_refine_decided_total", { outcome })).toBe(f.decided[outcome]);
      }
      expect(since("concolic_refine_duration_seconds_count")).toBe(f.queries);
      expect(since("concolic_refine_atoms_total", { class: "precise" })).toBe(f.atoms.precise);
      expect(since("concolic_refine_atoms_total", { class: "unknown" })).toBe(f.atoms.unknown);
      expect(since("concolic_refine_unknown_atoms_total")).toBe(Object.values(f.unknownByOp).reduce((a, b) => a + b, 0));
      expect(since("concolic_refine_static_vars_total")).toBe(f.staticVars);
      expect(since("concolic_refine_atoms_dropped_total")).toBe(f.atomsDropped);
      expect(since("concolic_refine_atoms_withheld_total")).toBe(f.withheld);
      expect(since("concolic_refine_lazy_rounds_count")).toBe(f.lazyRounds.reduce((a, b) => a + b, 0));
      expect(sample(text, "concolic_query_assertions_count", { ...t, stage: "refined" })).toBe(
        sample(text, "concolic_query_assertions_count", { ...t, stage: "sliced" }),
      );

      const server = await serveMetrics(0);
      try {
        const port = (server.address() as { port: number }).port;
        const res = await fetch(`http://127.0.0.1:${port}/metrics`);
        expect(res.status).toBe(200);
        const served = await res.text();
        expect(sample(served, "concolic_runs_total", t)).toBe(sample(text, "concolic_runs_total", t));
        expect(sample(served, "concolic_refine_resolved_total", t)).toBe(sample(text, "concolic_refine_resolved_total", t));
        expect(sample(served, "concolic_frontier_items", t)).toBe(Object.values(rep.frontier).reduce((a, b) => a + b, 0));
      } finally {
        server.close();
      }
    } finally {
      await s.close();
    }
    // closed sessions leave the gauges
    expect(sample(await metricsText(), "concolic_branch_sides", { target })).toBe(0);
  });
});
