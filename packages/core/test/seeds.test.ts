import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { Session, type Seed, type SessionOptions } from "../src/index.ts";

const file = fileURLToPath(new URL("./fixtures/seeds/targets.ts", import.meta.url));

const open = (exportName: string, o: Partial<SessionOptions> = {}) =>
  Session.create({ file, exportName, ledgerDir: mkdtempSync(path.join(tmpdir(), "concolic-seeds-")), replayOnV8: false, ...o });

const seed = (args: unknown[], extra: Partial<Seed> = {}): Seed => ({
  input: { args, mocks: {} },
  kind: "test",
  source: `test ${JSON.stringify(args)}`,
  outcome: { status: "return" },
  direct: true,
  ...extra,
});

const TOKEN = "session:abcdefghijkl#mnopqrstuvwxyz01234";
const messages = (s: Session) => s.findings().map((f) => f.message);

describe("seeds", () => {
  it("reaches code behind validation from a seed, and a 40-unit token without one", async () => {
    expect(TOKEN.length).toBe(40);
    const plain = await open("session");
    const seeded = await open("session");
    try {
      // strings have no length limit, so the solver finds such a token too
      await plain.explore({ maxRuns: 40, timeMs: 20_000 });
      expect(messages(plain)).toContain("planted: deep");
      const added = await seeded.addSeeds([seed([TOKEN, 1])]);
      expect(added.run).toBe(1);
      expect(added.seeds.mismatches).toEqual([]);
      const rep = await seeded.explore({ maxRuns: 40, timeMs: 20_000 });
      expect(messages(seeded)).toContain("planted: deep");
      expect(rep.seeds!.sidesByTests).toBeGreaterThan(0);
      expect(rep.seeds!.sidesBeyondTests).toBeGreaterThan(0);
    } finally {
      await plain.close();
      await seeded.close();
    }
  });

  it("does not solve paths the seeds already took, and expands their other sides", async () => {
    const s = await open("strict");
    try {
      await s.addSeeds([seed([5]), seed([13], { outcome: { status: "throw", name: "Error" } }), seed([7])]);
      // sides a seed took are never open
      for (const it of s.items) {
        const loc = s.sites.get(it.site)!;
        if (loc.covered[it.dir ? 1 : 0]) expect(it.status).toBe("seen");
      }
      const rep = await s.explore({ maxRuns: 50 });
      expect(rep.stopped).toBe("exhausted");
      expect(rep.coverage.sidesCovered).toBe(rep.coverage.sidesTotal);
      // the default input still runs
      expect(s.runs.some((r) => !r.seed)).toBe(true);
    } finally {
      await s.close();
    }
  });

  it("raises array bounds to hold seed arrays", async () => {
    const s = await open("batch");
    try {
      const xs = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
      const added = await s.addSeeds([seed([xs]), seed([Array(40).fill(1)])]);
      expect(added.run).toBe(1);
      expect(Object.keys(added.skipped)).toEqual(["xs: longer than 16"]);
      await s.explore({ maxRuns: 60 });
      expect(messages(s)).toContain("planted: ninth");
    } finally {
      await s.close();
    }
  });

  it("gives any, unknown and record parameters the shape of seed values", async () => {
    const s = await open("opaque");
    try {
      await s.addSeeds([seed([{ kind: "small", size: 1 }, { env: "dev", "a.b": "c" }])]);
      const [payload, tags] = s.schema.params.map((p) => p.node);
      expect(payload).toMatchObject({ kind: "object", open: true });
      expect(tags).toMatchObject({ kind: "object", open: true, fields: [{ name: "env", node: { kind: "string" } }] });
      // a key paths cannot name passes through concrete
      expect(s.runs[0]!.args[1]).toMatchObject({ "a.b": "c" });
      await s.explore({ maxRuns: 80 });
      expect(messages(s)).toContain("planted: opaque");
      expect(s.runs.some((r) => (r.args[1] as { env?: string }).env === "prod")).toBe(true);
    } finally {
      await s.close();
    }
  });

  it("marks directly asserted throws expected without recording a decision", async () => {
    const s = await open("strict");
    try {
      const throws = (name: string) => ({ status: "throw" as const, name });
      const added = await s.addSeeds([
        seed([-1], { outcome: throws("RangeError"), source: "rejects negatives" }),
        // caught by code between the test and the target: not asserted
        seed([13], { outcome: throws("Error"), direct: false }),
      ]);
      const byName = new Map(s.findings().map((f) => [f.name, f]));
      expect(byName.get("RangeError")).toMatchObject({ triage: "expected", expectedBy: "rejects negatives", note: "asserted by rejects negatives" });
      expect(byName.get("Error")!.triage).toBe("new");
      expect(added.newFindings.map((f) => f.name)).toEqual(["Error"]);
      expect(added.seeds.expected).toBe(1);
      const ledger = JSON.parse(readFileSync(s.ledgerPath(), "utf8")) as { findings: { name: string; triage: string; note?: string }[] };
      expect(ledger.findings.find((f) => f.name === "RangeError")).toMatchObject({ triage: "new" });
      expect(ledger.findings.find((f) => f.name === "RangeError")!.note).toBeUndefined();
      // an operator's decision is kept
      await s.triage(byName.get("RangeError")!.id, "bug");
      await s.addSeeds([seed([-2], { outcome: throws("RangeError") })]);
      expect(byName.get("RangeError")!.triage).toBe("bug");
    } finally {
      await s.close();
    }
  });

  it("reports seeds that behave differently here, and skips ones that do not fit", async () => {
    const s = await open("strict");
    try {
      const added = await s.addSeeds([
        seed([1], { outcome: { status: "throw", name: "DbError" }, mocks: ["./db.ts"] }),
        seed(["one"]),
        seed([]),
      ]);
      expect(added.run).toBe(1);
      expect(added.skipped).toEqual({ "n: not a number": 2 });
      expect(added.seeds.mismatches).toMatchObject([{ expected: { status: "throw" }, got: { status: "return" }, mocks: ["./db.ts"] }]);
    } finally {
      await s.close();
    }
  });

  it("resumes from states of seeded sessions as a fresh run would", async () => {
    const s = await Session.create({
      file: fileURLToPath(new URL("../../../examples/deep.ts", import.meta.url)),
      exportName: "pipeline",
      ledgerDir: mkdtempSync(path.join(tmpdir(), "concolic-seeds-")),
      replayOnV8: false,
      resume: true,
      verifyResumes: 1,
    });
    try {
      await s.addSeeds([seed([20, 23, 1, 2]), seed([100_000, 5, -40_000, 7])]);
      await s.explore({ maxRuns: 60 });
      expect(s.resumeStats.resumed).toBeGreaterThan(0);
      expect(s.resumeMismatches).toEqual([]);
      expect(messages(s)).toContain("planted: deep");
    } finally {
      await s.close();
    }
  });

  it("asks the solver the same queries without seeds", async () => {
    const a = await open("session", { cache: false });
    const b = await open("session", { cache: false });
    try {
      const nothing = await b.addSeeds([]);
      expect(nothing).toMatchObject({ run: 0, newFindings: [], seeds: { runs: { test: 0, schema: 0 }, mismatches: [] } });
      await a.explore({ maxRuns: 15 });
      await b.explore({ maxRuns: 15 });
      expect(b.solverStats.calls).toBe(a.solverStats.calls);
      expect(b.seedReport()).toBeUndefined();
    } finally {
      await a.close();
      await b.close();
    }
  });
});
