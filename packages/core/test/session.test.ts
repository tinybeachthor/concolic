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
      // Math.floor is reported as unmodeled, at its source line
      expect(s.unmodeled().some((e) => e.detail === "floor" && e.source?.line === 11)).toBe(true);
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

  it("keeps unsupported parameters concrete", async () => {
    const s = await Session.create({ file: ex("bits.ts"), exportName: "label" });
    try {
      const rep = await s.explore({ maxRuns: 20 });
      expect(rep.coverage.sidesCovered).toBe(2);
      expect(s.runs.some((r) => r.status === "return" && r.value === null)).toBe(true);
    } finally {
      await s.close();
    }
  });
});
