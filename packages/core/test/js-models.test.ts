// Natives the engine cannot follow run as JS models (host/models.js) when they
// are called with symbolic values: what they return carries shadows, and their
// branches on the input are conditions the solver can flip.
import { describe, expect, it } from "vitest";
import { fileURLToPath } from "node:url";
import { Session, isModelSite } from "../src/index.ts";

const file = fileURLToPath(new URL("../../../examples/regex-models.ts", import.meta.url));
const NATIVES = /^(exec|replace|match|search|split|\[Symbol\.(replace|match|search|split)\])$/;

async function explore(exportName: string, maxRuns = 400) {
  const s = await Session.create({ file, exportName, resume: false });
  const rep = await s.explore({ maxRuns, timeMs: 60_000, stopWhen: "plateau" });
  return { s, rep };
}

describe("models of natives", () => {
  for (const [name, message] of [
    ["squeezed", "spaced abc"],
    ["escaped", "amp then lt"],
    ["digits", "three numbers"],
    ["fields", "x in the third field"],
    ["where", "b at 2"],
  ] as const) {
    it(`${name}: follows the regex or string method and reaches the branch behind it`, async () => {
      const { s, rep } = await explore(name);
      try {
        expect(rep.newFindings.map((f) => f.message)).toContain(message);
        expect(s.unmodeled().filter((e) => e.kind === "unmodeled-call" && NATIVES.test(e.detail))).toEqual([]);
        // the sites in models are counted apart from the target's
        expect(rep.coverage.models?.sites).toBeGreaterThan(0);
        const model = [...s.sites.keys()].filter(isModelSite).length;
        expect(model).toBe(rep.coverage.models?.sites);
        expect(rep.coverage.sites + model).toBe(s.sites.size);
      } finally {
        await s.close();
      }
    });
  }

  it("a capture group read after exec is a condition on the input", async () => {
    const { s, rep } = await explore("setting");
    try {
      // the target's branch on m[1] is reached: the match is the model's
      expect(rep.coverage.sites).toBeGreaterThan(0);
      expect(s.unmodeled().filter((e) => e.kind === "unmodeled-call" && NATIVES.test(e.detail))).toEqual([]);
    } finally {
      await s.close();
    }
  });

  it("a pattern the models do not take (the u flag) is left to the native", async () => {
    const { s } = await explore("unicodeWord", 60);
    try {
      expect(s.unmodeled().some((e) => e.kind === "unmodeled-call" && e.detail === "exec")).toBe(true);
    } finally {
      await s.close();
    }
  });

  it("a wrong model is caught against the native", async () => {
    const { s, rep } = await explore("trimmed", 60);
    try {
      expect(rep.newFindings.map((f) => f.message)).not.toContain("the wrong model was used");
      expect(s.unmodeled().some((e) => e.kind === "model-divergent")).toBe(true);
    } finally {
      await s.close();
    }
  });

  it("no model runs without symbolic values", async () => {
    const s = await Session.create({ file, exportName: "squeezed", resume: false });
    try {
      const r = await s.runInput(["a b c"]);
      expect(r.error?.message).toBe("spaced abc");
    } finally {
      await s.close();
    }
  });
});
