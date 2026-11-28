// Solver speedups must not change what exploration finds: each is compared
// against a session with it turned off.
import { mkdtempSync } from "node:fs";
import nodePath from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { Session, type SessionOptions } from "../src/index.ts";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const tmp = () => mkdtempSync(nodePath.join(tmpdir(), "concolic-"));

const TARGETS: [string, string][] = [
  ["classify.ts", "quote"],
  ["strings.ts", "parseDuration"],
  ["orders.ts", "orderTotal"],
  ["deep.ts", "pipeline"],
  ["text.ts", "parseFlag"],
];

async function outcome(file: string, exportName: string, extra: Partial<SessionOptions>) {
  const s = await Session.create({
    file: nodePath.join(root, "examples", file),
    exportName,
    ledgerDir: tmp(),
    replayOnV8: false,
    resume: false,
    ...extra,
  });
  try {
    const rep = await s.explore({ maxRuns: 400, timeMs: 30_000 });
    return {
      rep,
      covered: rep.coverage.sidesCovered,
      findings: s
        .findings()
        .map((f) => `${f.kind}:${f.name}:${f.location?.line}`)
        .sort(),
    };
  } finally {
    await s.close();
  }
}

describe("query cache", () => {
  it("answers a repeated exploration from the cache file", async () => {
    const cacheDir = tmp();
    // without refinement, which answers most of these before the cache
    const first = await outcome("orders.ts", "orderTotal", { cacheDir, refine: false });
    const second = await outcome("orders.ts", "orderTotal", { cacheDir, refine: false });
    expect(first.rep.solver.calls).toBeGreaterThan(20);
    expect(second.rep.solver.calls).toBe(0);
    expect(second.rep.solver.cacheHits.exact + second.rep.solver.cacheHits.core).toBeGreaterThan(20);
    expect(second.covered).toBe(first.covered);
    expect(second.findings).toEqual(first.findings);
  });

  for (const [file, exp] of TARGETS) {
    it(`finds the same with and without cache and cores on ${exp}`, async () => {
      const off = await outcome(file, exp, { cache: false, unsatCores: false });
      const on = await outcome(file, exp, {});
      expect(on.covered).toBe(off.covered);
      expect(on.findings).toEqual(off.findings);
    });
  }
});

describe("concretization", () => {
  it("runs inputs the focus does not depend on concrete, and still covers the focus", async () => {
    const file = nodePath.join(root, "examples/orders.ts");
    const lines = (await import("node:fs")).readFileSync(file, "utf8").split("\n");
    const startLine = lines.findIndex((l) => l.includes("order.coupon !== undefined")) + 1;
    const endLine = lines.findIndex((l) => l.includes('"bad coupon"')) + 1;
    const s = await Session.create({ file, exportName: "orderTotal", ledgerDir: tmp(), replayOnV8: false });
    try {
      s.setFocus({ file, startLine, endLine });
      const rep = await s.explore({ maxRuns: 200, timeMs: 30_000 });
      expect(rep.focus!.fullyCovered).toBe(rep.focus!.branches);
      // inputs only computed with (item prices) run concrete; the coupon and
      // everything branched on in orderTotal itself stay symbolic
      const concrete = s.concreteInputs() ?? [];
      expect(concrete.length).toBeGreaterThan(0);
      expect(concrete.some((n) => n.startsWith("arg0.coupon") || n === "arg0.id")).toBe(false);
      // runs after the focus was reached trace only the coupon
      const last = s.runs.at(-1)!;
      expect(last.sym!.vars.map((v) => v.name).every((n) => !concrete.includes(n))).toBe(true);
    } finally {
      await s.close();
    }
  });
});

describe("parallel workers", () => {
  for (const [file, exp] of TARGETS) {
    it(`finds the same with 4 workers on ${exp}`, async () => {
      const one = await outcome(file, exp, { workers: 1 });
      const four = await outcome(file, exp, { workers: 4 });
      expect(four.covered).toBe(one.covered);
      expect(four.findings).toEqual(one.findings);
    });
  }
});

describe("plateau stop", () => {
  it("stops once runs stop adding coverage, with every side covered", async () => {
    const s = await Session.create({
      file: nodePath.join(root, "examples/real/cookie/harness.ts"),
      exportName: "parseSetCookieTarget",
      ledgerDir: tmp(),
      replayOnV8: false,
    });
    try {
      const rep = await s.explore({ stopWhen: "plateau", plateauRuns: 40, maxRuns: 5000, timeMs: 60_000 });
      expect(rep.stopped).toBe("plateau");
      expect(rep.coverage.sidesCovered).toBe(rep.coverage.sidesTotal);
      expect(rep.runs).toBeLessThan(1000);
    } finally {
      await s.close();
    }
  });
});

describe("bit-vector encoding", () => {
  for (const [file, exp] of TARGETS) {
    it(`finds the same with and without it on ${exp}`, async () => {
      const off = await outcome(file, exp, { bv: false });
      const on = await outcome(file, exp, { bv: true });
      expect(on.covered).toBe(off.covered);
      expect(on.findings).toEqual(off.findings);
    });
  }
});

describe("slicing", () => {
  for (const [file, exp] of TARGETS) {
    it(`finds the same on ${exp}`, async () => {
      const off = await outcome(file, exp, { slice: false });
      const on = await outcome(file, exp, { slice: true });
      expect(on.covered).toBe(off.covered);
      expect(on.findings).toEqual(off.findings);
      expect(on.rep.frontier.diverged).toBeLessThanOrEqual(off.rep.frontier.diverged);
      expect(on.rep.solver.assertsSliced).toBeLessThanOrEqual(on.rep.solver.assertsFull);
    });
  }
});

describe("refinement", () => {
  for (const [file, exp] of TARGETS) {
    it(`finds the same with and without it on ${exp}`, async () => {
      const off = await outcome(file, exp, { refine: false });
      // by default and with the lazy stage
      for (const extra of [{}, { refineRounds: 3 }]) {
        const on = await outcome(file, exp, extra);
        expect(on.covered).toBe(off.covered);
        expect(on.findings).toEqual(off.findings);
        expect(on.rep.solver.assertsRefined).toBeLessThanOrEqual(on.rep.solver.assertsSliced);
        expect(on.rep.solver.refine.queries).toBeGreaterThan(0);
      }
      expect(off.rep.solver.refine.queries).toBe(0);
    });
  }
});
