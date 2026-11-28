import { describe, expect, it } from "vitest";
import { fileURLToPath } from "node:url";
import { Session } from "../src/index.ts";

const ex = (f: string) => fileURLToPath(new URL(`../../../examples/${f}`, import.meta.url));

describe("Session (M1)", () => {
  it("finds both planted bugs in quote() with full branch coverage", async () => {
    const s = await Session.create({ file: ex("classify.ts"), exportName: "quote" });
    try {
      const rep = await s.explore({ maxRuns: 500 });
      expect(rep.stopped).toBe("exhausted");
      const msgs = rep.newFindings.map((f) => f.message).sort();
      expect(msgs).toEqual(["discount divisor is zero", "magic price"]);
      for (const f of rep.newFindings) {
        expect(f.location?.file).toBe(ex("classify.ts"));
        // every finding's input reproduces it
        const again = await s.runInput(f.args);
        expect(again.error?.message).toBe(f.message);
      }
      expect(rep.coverage.sidesCovered).toBe(rep.coverage.sidesTotal);
      expect(rep.frontier.diverged).toBe(0);
      expect(s.nondeterministic).toBe(0);
      // Math.floor and the template literal are modeled since M2
      expect(s.unmodeled()).toEqual([]);
    } finally {
      await s.close();
    }
  });

  it("solves through bitwise ops and optional booleans", async () => {
    const s = await Session.create({ file: ex("bits.ts"), exportName: "checksum" });
    try {
      const rep = await s.explore({ maxRuns: 200 });
      const msgs = rep.newFindings.map((f) => f.message).sort();
      expect(msgs).toEqual(["checksum collision", "negative input in strict mode"]);
      const collision = rep.newFindings.find((f) => f.message === "checksum collision")!;
      const [a, b] = collision.args as number[];
      expect((((a! << 3) ^ b!) & 0xff) === 0x5a && a! > 1000).toBe(true);
    } finally {
      await s.close();
    }
  });

  it("explores string parameters", async () => {
    const s = await Session.create({ file: ex("bits.ts"), exportName: "label" });
    try {
      const rep = await s.explore({ maxRuns: 20 });
      expect(rep.coverage.sidesCovered).toBe(2);
    } finally {
      await s.close();
    }
  });
});

describe("Session (M2)", () => {
  async function explore(file: string, exportName: string, maxRuns = 300) {
    const s = await Session.create({ file: ex(file), exportName });
    const rep = await s.explore({ maxRuns, timeMs: 60_000 });
    return { s, rep };
  }

  it("parses strings to reach a planted bug", async () => {
    const { s, rep } = await explore("strings.ts", "parseDuration");
    try {
      const bug = rep.newFindings.find((f) => f.message === "planted: day overflow");
      expect(bug).toBeDefined();
      const input = bug!.args[0] as string;
      expect(input).toMatch(/^\d{3,6}d$/);
      expect(parseInt(input, 10)).toBeGreaterThan(365);
      expect(rep.coverage.sidesCovered).toBe(rep.coverage.sidesTotal);
      expect(rep.frontier.diverged).toBe(0);
    } finally {
      await s.close();
    }
  });

  it("flips literal unions and optional parameters", async () => {
    const { s, rep } = await explore("strings.ts", "formatLog");
    try {
      expect(rep.newFindings.map((f) => f.message)).toEqual(["planted: error without code"]);
      expect(rep.coverage.sidesCovered).toBe(rep.coverage.sidesTotal);
      expect(rep.frontier.diverged).toBe(0);
      // toUpperCase is modeled: the level stays symbolic past it
      expect(s.unmodeled().map((e) => e.detail)).not.toContain("toUpperCase");
      // every run uses one of the declared levels
      for (const r of s.runs) expect(["debug", "info", "warn", "error"]).toContain(r.args[0]);
    } finally {
      await s.close();
    }
  });

  it("builds structured inputs to reach a deep planted bug", async () => {
    const { s, rep } = await explore("orders.ts", "orderTotal", 500);
    try {
      const bug = rep.newFindings.find((f) => f.message === "planted: free express order");
      expect(bug).toBeDefined();
      const order = bug!.args[0] as {
        id: string;
        items: { qty: number; price: number }[];
        shipping: { kind: string; zip?: string; express?: boolean };
      };
      expect(order.id.startsWith("ord_")).toBe(true);
      expect(order.items.length).toBeGreaterThan(2);
      expect(order.shipping).toMatchObject({ kind: "delivery", express: true });
      expect(order.shipping.zip).toHaveLength(5);
      // the input reproduces the bug
      expect((await s.runInput(bug!.args)).error?.message).toBe("planted: free express order");
      expect(rep.coverage.sidesCovered).toBe(rep.coverage.sidesTotal);
      expect(rep.frontier.diverged).toBe(0);
    } finally {
      await s.close();
    }
  });
});
