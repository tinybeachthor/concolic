// apply, call, Reflect.apply and bind hand their arguments to a function and
// its result back, so the result keeps its shadow and nothing is pinned
// (resumed runs are covered in resume.test.ts).
import { describe, expect, it } from "vitest";
import { fileURLToPath } from "node:url";
import { Session } from "../src/index.ts";
import { Evaluator } from "../src/evaluate.ts";

const file = fileURLToPath(new URL("../../../examples/forwarding.ts", import.meta.url));

/** every recorded condition, evaluated on the run's own input, went the way
    the run did */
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

describe("results through apply, call and bind", () => {
  for (const [name, messages] of [
    ["applied", ["applied"]],
    ["called", ["called"]],
    ["reflected", ["reflected"]],
    ["bound", ["bound"]],
    ["fromArray", ["from an array"]],
    ["fromSpread", ["spread"]],
    ["fromReflect", ["reflected array"]],
    ["fromRest", ["spread rest"]],
    ["intoArray", ["into an array"]],
    ["borrowed", ["borrowed", "reflected method"]],
    ["boundThis", ["bound this"]],
    ["modeled", ["replaced", "quoted"]],
    ["ownApply", ["own apply"]],
    ["ownCall", ["own call"]],
    ["ownReflect", ["own reflect"]],
    ["ownBound", ["own bound"]],
    ["chained", ["call of call", "apply of call", "apply of bound"]],
  ] as const) {
    it(`${name}: reaches ${messages.join(", ")}`, async () => {
      // no mutants: the solver has to find these
      const s = await Session.create({ file, exportName: name, resume: false, mutate: false });
      try {
        const rep = await s.explore({ maxRuns: 400, timeMs: 60_000, stopWhen: "plateau" });
        expect(rep.newFindings.map((f) => f.message)).toEqual(expect.arrayContaining([...messages]));
        expect(s.unmodeled()).toEqual([]);
        expect(checkConditions(s)).toBeGreaterThan(0);
      } finally {
        await s.close();
      }
    });
  }

  // push and pop are not modeled, so the names are not checked here
  for (const [name, message] of [
    ["pushedThenSpread", "pushed"],
    ["poppedThenApplied", "popped"],
  ] as const) {
    it(`${name}: follows the length of an array that changed`, async () => {
      const s = await Session.create({ file, exportName: name, resume: false, mutate: false });
      try {
        const rep = await s.explore({ maxRuns: 400, timeMs: 60_000, stopWhen: "plateau" });
        expect(rep.newFindings.map((f) => f.message)).toContain(message);
        expect(checkConditions(s)).toBeGreaterThan(0);
      } finally {
        await s.close();
      }
    });
  }

  // no guard on a length or size: the conditions on them are all that leads here
  for (const [name, messages] of [
    ["lengthAfterPush", ["three long"]],
    ["lengthAfterPop", ["two left"]],
    ["lengthAfterMany", ["three after many"]],
    ["spreadSet", ["two members"]],
    ["spreadMap", ["two entries", "three keys"]],
    ["spreadSetIntoCall", ["codes of a set"]],
  ] as const) {
    it(`${name}: follows the size of the collection (${messages.join(", ")})`, async () => {
      const s = await Session.create({ file, exportName: name, resume: false, mutate: false });
      try {
        const rep = await s.explore({ maxRuns: 400, timeMs: 60_000, stopWhen: "plateau" });
        expect(rep.newFindings.map((f) => f.message)).toEqual(expect.arrayContaining([...messages]));
        expect(checkConditions(s)).toBeGreaterThan(0);
      } finally {
        await s.close();
      }
    });
  }

  it("pins nothing when values are only handed on", async () => {
    const s = await Session.create({ file, exportName: "handedOn" });
    try {
      const run = await s.runInput(["ab", 3]);
      expect(run.value).toBe("some");
      expect(run.sym!.trace.length).toBe(1);
      expect(run.sym!.pins ?? []).toEqual([]);
      expect(s.unmodeled()).toEqual([]);
    } finally {
      await s.close();
    }
  });

  it("pins the length of an array-like that is applied", async () => {
    const s = await Session.create({ file, exportName: "arrayLike" });
    try {
      const run = await s.runInput([2, "ab"]);
      expect(run.status).toBe("return");
      expect(run.sym!.pins?.length).toBe(1);
    } finally {
      await s.close();
    }
  });
});
