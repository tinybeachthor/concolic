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

      const server = await serveMetrics(0);
      try {
        const port = (server.address() as { port: number }).port;
        const res = await fetch(`http://127.0.0.1:${port}/metrics`);
        expect(res.status).toBe(200);
        const served = await res.text();
        expect(sample(served, "concolic_runs_total", t)).toBe(sample(text, "concolic_runs_total", t));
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
