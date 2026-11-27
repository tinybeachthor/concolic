import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { extractSchema, staticBranches, UNDEFINED } from "../../frontend/src/index.ts";
import { AssumptionError, compileAssumption, jsLiteral, Session } from "../src/index.ts";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const ex = (f: string) => path.join(root, "examples", f);
const tmp = () => mkdtempSync(path.join(tmpdir(), "concolic-"));

describe("assumptions", () => {
  const orders = extractSchema({ file: ex("orders.ts"), exportName: "orderTotal" });

  it("compiles TypeScript expressions over parameter names", () => {
    const a = compileAssumption('order.items.length > 2 && order.id.startsWith("ord_") && order.coupon !== undefined', orders);
    expect(a.vars.map((v) => v.name).sort()).toEqual(["arg0.coupon$present", "arg0.id", "arg0.items.length"]);
    expect(a.smt("Int")).toBe(
      '(and (and (> |arg0.items.length| 2) (str.prefixof "ord_" |arg0.id|)) (not (not |arg0.coupon$present|)))',
    );
    // bit-vector queries convert numeric variables
    expect(compileAssumption("order.items[0].qty < 3", orders).smt("BV")).toMatch(/bv2int \|arg0\.items\[0\]\.qty\|/);
    expect(compileAssumption("order.id.length === 4", orders).smt("Int")).toBe("(= (str.len |arg0.id|) 4)");
  });

  it("rejects what it cannot express", () => {
    expect(() => compileAssumption("order.items", orders)).toThrow(AssumptionError);
    expect(() => compileAssumption("order.id === 3", orders)).toThrow(/cannot compare/);
    expect(() => compileAssumption("order.id.toUpperCase() === 'X'", orders)).toThrow(/methods/);
    expect(() => compileAssumption("order.id ===", orders)).toThrow(AssumptionError);
  });
});

describe("Session steering", () => {
  it("explains paths as source conditions", async () => {
    const s = await Session.create({ file: ex("classify.ts"), exportName: "quote", ledgerDir: tmp() });
    try {
      await s.explore({ maxRuns: 200 });
      const magic = s.findings().find((f) => f.message === "magic price")!;
      const steps = s.explain(magic.firstRun).steps;
      expect(steps.map((st) => st.condition)).toContain("member");
      expect(steps.at(-1)!.condition).toMatch(/=== 1335$/);
      expect(steps.at(-1)!.snippet).toBe('if (price === 1335) throw new Error("magic price");');
    } finally {
      await s.close();
    }
  });

  it("blocks items under an assumption and reopens them on retract", async () => {
    const s = await Session.create({ file: ex("classify.ts"), exportName: "quote", ledgerDir: tmp() });
    try {
      // both planted bugs need age > 40 or items === 134
      const { assumption, seed } = await s.assume("age < 40 && items === 3");
      expect(seed.args[2]).toBe(3);
      const rep = await s.explore({ maxRuns: 100 });
      // every solved run respects the assumption
      for (const r of s.runs.slice(seed.id)) expect(r.args[2]).toBe(3);
      expect(rep.newFindings).toEqual([]);
      const blocked = s.items.filter((i) => i.blockedBy?.includes(assumption.id)).length;
      expect(blocked).toBeGreaterThan(0);
      expect(s.retract(assumption.id)).toBe(true);
      expect(s.items.filter((i) => i.blockedBy).length).toBe(0);
      const again = await s.explore({ maxRuns: 300 });
      expect(again.newFindings.map((f) => f.message).sort()).toEqual(["discount divisor is zero", "magic price"]);
    } finally {
      await s.close();
    }
  });

  it("lists frontier items with the condition they need", async () => {
    const s = await Session.create({ file: ex("classify.ts"), exportName: "quote", ledgerDir: tmp() });
    try {
      await s.runInput([30, false, 2]);
      const items = s.frontier();
      expect(items.length).toBeGreaterThan(0);
      expect(items[0]!.want).toBe("age < 0");
      expect(items[0]!.snippet).toBe('if (age < 0 || age > 150) return "invalid age";');
      const { item, run } = await s.exploreItem(items[0]!.id);
      expect(item.status).toBe("seen");
      expect(run!.value).toBe("invalid age");
    } finally {
      await s.close();
    }
  });

  it("keeps triage decisions in the ledger across sessions", async () => {
    const ledgerDir = tmp();
    const s1 = await Session.create({ file: ex("strings.ts"), exportName: "formatLog", ledgerDir });
    const rep = await s1.explore({ maxRuns: 50 });
    const f = rep.newFindings[0]!;
    await s1.triage(f.id, "expected", "documented behavior");
    await s1.close();

    const s2 = await Session.create({ file: ex("strings.ts"), exportName: "formatLog", ledgerDir });
    try {
      expect(s2.findings()).toMatchObject([{ triage: "expected", note: "documented behavior", firstRun: -1 }]);
      const rep2 = await s2.explore({ maxRuns: 50 });
      expect(rep2.newFindings).toEqual([]);
      expect(s2.findings()[0]!.firstRun).toBeGreaterThanOrEqual(0);
    } finally {
      await s2.close();
    }
  });

  it("exports a vitest test that reproduces the finding", async () => {
    const dir = tmp();
    const s = await Session.create({ file: ex("pricing/checkout.ts"), exportName: "checkout", ledgerDir: tmp() });
    try {
      await s.mock(ex("pricing/limits.ts"), "loadLimits");
      await s.explore({ maxRuns: 300 });
      const bug = s.findings().find((f) => f.message?.startsWith("planted"))!;
      await s.exportTest(bug.id, path.join(dir, "repro.test.ts"));
    } finally {
      await s.close();
    }
    const vitest = path.join(root, "node_modules/vitest/vitest.mjs");
    const r = spawnSync(process.execPath, [vitest, "run", "--dir", dir], { cwd: root, encoding: "utf8" });
    expect(r.status).toBe(1);
    expect(r.stdout + r.stderr).toMatch(/Error: planted: fraud check misfires/);
  });
});

describe("helpers", () => {
  it("lists static branch points", () => {
    const bs = staticBranches(ex("classify.ts"));
    expect(bs.map((b) => b.kind)).toEqual(["if", "or", "if", "if", "if", "if", "and", "if", "loop", "and", "if", "and", "and", "ternary"]);
    expect(bs[0]).toMatchObject({ line: 6, fn: "quote", text: "age < 0 || age > 150" });
  });

  it("renders inputs as JS", () => {
    expect(jsLiteral({ a: [1, UNDEFINED], "b-c": "x", d: null })).toBe('{ a: [1, undefined], "b-c": "x", d: null }');
  });
});
