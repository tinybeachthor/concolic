// String.fromCharCode, JSON.stringify and isNaN keep the shadows of symbolic
// values: the engine follows the first and last, a model in host/models.js the
// second (its comparison with the native in Node is in native-models.test.ts).
import { describe, expect, it } from "vitest";
import { fileURLToPath } from "node:url";
import { Session } from "../src/index.ts";
import { Evaluator } from "../src/evaluate.ts";

const file = fileURLToPath(new URL("../../../examples/builtins.ts", import.meta.url));
const NATIVES = /^(fromCharCode|stringify|isNaN)$/;

async function explore(exportName: string) {
  const s = await Session.create({ file, exportName, resume: false });
  const rep = await s.explore({ maxRuns: 400, timeMs: 60_000, stopWhen: "plateau" });
  return { s, found: rep.newFindings.map((f) => f.message), rep };
}

const lost = (s: Session) =>
  s.unmodeled().filter((e) => e.kind === "model-divergent" || (e.kind === "unmodeled-call" && NATIVES.test(e.detail)));

/** every recorded condition, evaluated on the run's own input, went the way
    the run did: the expressions mean what the natives computed */
function checkConditions(s: Session): number {
  let checked = 0;
  for (const run of s.runs) {
    const sym = run.sym;
    if (!sym) continue;
    const env = new Map(sym.vars.map((v) => [v.name, v.concrete]));
    const ev = new Evaluator(sym, (name) => env.get(name) as number | string | undefined, true);
    for (const [line, col, , node, taken] of sym.trace) {
      const truth = ev.truth(node);
      if (truth === undefined) continue;
      expect(truth, `${line}:${col} on ${JSON.stringify(run.args)}`).toBe(!!taken);
      checked++;
    }
  }
  return checked;
}

describe("builtins that keep symbolic values", () => {
  for (const [name, messages] of [
    ["fromOne", ["Q"]],
    ["caesar", ["shifted"]],
    ["spread", ["spread"]],
    ["quoted", ["hi", "starts with an escape"]],
    ["record", ["admin of seven", "exact record"]],
    ["indented", ["indented"]],
    ["escapes", ["a quote", "a backslash"]],
    ["numeric", ["hex", "spaced float", "infinity"]],
    ["notNumeric", ["trailing letter"]],
    ["blank", ["empty counts as zero"]],
    ["parsed", ["bare 0x", "signed", "pixels"]],
    ["converted", ["seventy-seven"]],
  ] as const) {
    it(`${name}: reaches ${messages.join(", ")}`, async () => {
      const { s, found } = await explore(name);
      try {
        expect(found).toEqual(expect.arrayContaining([...messages]));
        expect(lost(s)).toEqual([]);
        expect(checkConditions(s)).toBeGreaterThan(0);
      } finally {
        await s.close();
      }
    });
  }

  it("an object with a toJSON is left to the native", async () => {
    const { s } = await explore("custom");
    try {
      expect(s.unmodeled().some((e) => e.kind === "unmodeled-call" && e.detail === "stringify")).toBe(true);
      expect(s.unmodeled().filter((e) => e.kind === "model-divergent")).toEqual([]);
    } finally {
      await s.close();
    }
  });

  it("console.log of symbolic values runs no model", async () => {
    const { s, rep } = await explore("logged");
    try {
      expect(rep.coverage.models?.sites ?? 0).toBe(0);
      expect(s.unmodeled()).toEqual([]);
    } finally {
      await s.close();
    }
  });
});
