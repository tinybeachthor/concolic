import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { Session } from "../src/index.ts";

const root = fileURLToPath(new URL("./fixtures/seeds/project", import.meta.url));
const file = `${root}/src/target.ts`;

const open = (exportName: string) =>
  Session.create({ file, exportName, ledgerDir: mkdtempSync(path.join(tmpdir(), "concolic-tests-")), replayOnV8: false });

describe("seedFromTests", () => {
  it("seeds from passing tests and finds what lies behind them", async () => {
    const s = await open("session");
    try {
      const r = await s.seedFromTests({ root });
      expect(r.capture).toMatchObject({ runners: ["vitest"], calls: 3, errors: [] });
      expect(r.run).toBe(3);
      expect(r.seeds.mismatches).toEqual([]);
      await s.explore({ maxRuns: 40 });
      expect(s.findings().map((f) => f.message)).toContain("planted: deep");
    } finally {
      await s.close();
    }
  });

  it("marks asserted throws, reports mocked behaviour and suggests conditions", async () => {
    const s = await open("price");
    try {
      const r = await s.seedFromTests({ root });
      expect(r.run).toBe(4);
      expect(r.seeds.expected).toBe(1);
      expect(s.findings().find((f) => f.name === "RangeError")).toMatchObject({ triage: "expected", note: "asserted by rejects empty orders" });
      // the database is mocked in the tests, not here
      expect(r.seeds.mismatches[0]).toMatchObject({ expected: { status: "return" }, got: { name: "TypeError" }, mocks: ["../src/db.ts"] });
      await s.mock(`${root}/src/db.ts`, "limit");
      const suggestions = await s.suggestions();
      const precondition = suggestions.find((x) => x.kind === "precondition")!;
      expect(precondition).toMatchObject({ expr: "!(order.qty < 1)", usable: true, evidence: ["rejects empty orders"] });
      // nothing applies by itself
      expect(s.assumptions).toEqual([]);
    } finally {
      await s.close();
    }
  });

  it("suggests ranges and fast-check conditions", async () => {
    const s = await open("clamp");
    try {
      await s.seedFromTests({ root });
      const suggestions = await s.suggestions();
      const exprs = suggestions.map((x) => [x.kind, x.expr, x.usable]);
      expect(exprs).toContainEqual(["generator", "n >= 1 && n <= 9", true]);
      expect(exprs).toContainEqual(["precondition", "n !== 5", true]);
      // the range of the calls agrees with the generator: one suggestion
      expect(suggestions.find((x) => x.expr === "n >= 1 && n <= 9")!.evidence).toEqual([expect.stringContaining("clamp.test.ts:"), "keeps small numbers"]);
      for (const x of await s.suggestions()) if (x.usable) await s.assume(x.expr).catch(() => {});
    } finally {
      await s.close();
    }
  });

  it("gives an unknown parameter the shape tests pass", async () => {
    const s = await open("lookup");
    try {
      await s.seedFromTests({ root });
      expect(s.schema.params[0]!.node).toMatchObject({ kind: "object", open: true });
      await s.explore({ maxRuns: 40 });
      expect(s.findings().map((f) => f.message)).toContain("planted: lookup");
    } finally {
      await s.close();
    }
  });
});
