import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { bundleTarget, extractSchema } from "../../frontend/src/index.ts";
import { Session, SymOp, Zygote, type SessionOptions } from "../src/index.ts";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const ex = (f: string) => path.join(root, "examples", f);
const tmp = () => mkdtempSync(path.join(tmpdir(), "concolic-"));

async function explore(file: string, exportName: string, o: Partial<SessionOptions>, mock?: [string, string], first?: unknown[]) {
  const s = await Session.create({ file: ex(file), exportName, ledgerDir: tmp(), ...o });
  try {
    if (mock) await s.mock(ex(mock[0]), mock[1]);
    if (first) await s.runInput(first);
    const rep = await s.explore({ maxRuns: 400 });
    return { rep, findings: s.findings().map((f) => f.message).sort(), mismatches: s.resumeMismatches };
  } finally {
    await s.close();
  }
}

describe("host checkpoints", () => {
  it("resumes a suspended state with new input values", async () => {
    const file = ex("classify.ts");
    const schema = extractSchema({ file, exportName: "quote" });
    const { bundlePath } = await bundleTarget({ file, exportName: "quote" }, { schema, outDir: tmp() });
    const z = await Zygote.start(bundlePath);
    try {
      // age 30, member, 2 items; leave a state before the 3rd symbolic branch
      const first = await z.run({ args: [30, true, 2], mocks: {} }, { checkpoints: [2] });
      expect(first.checkpoints).toEqual([{ state: expect.any(Number), depth: 2 }]);
      const state = first.checkpoints[0]!.state;
      // the first two branches only look at age; change items and member
      const input = { args: [30, false, 134], mocks: {} };
      const resumed = await z.resume(state, { arg0: 30, arg1: false, arg2: 134 }, input);
      const fresh = await z.run(input);
      expect(resumed.resumed).toBe(state);
      expect(resumed.value).toBe(fresh.value);
      expect(resumed.sym!.trace.map((t) => t[4])).toEqual(fresh.sym!.trace.map((t) => t[4]));
      // a state can be resumed again
      const again = await z.resume(state, { arg0: 30, arg1: true, arg2: 134 }, { args: [30, true, 134], mocks: {} });
      expect(again.status).toBe("throw");
      expect(again.error?.message).toBe("magic price");
      z.drop(state);
      const gone = await z.resume(state, {}, input);
      expect(gone.error).toMatchObject({ name: "ResumeError", message: "state gone" });
    } finally {
      await z.close();
    }
  });
});

// see examples/resume-natives.ts: a finding or a mismatch is a stale value
describe("resume past native code", () => {
  const strings = ["arrayJoin", "objectPlus", "looseEquals", "objectKey", "defaultSort", "predicate", "replacer", "popped",
    "called", "mapValues", "boxed", "compiled", "threw", "errorText", "yieldedKeys", "iteratorJoined", "boundArg",
    "boundReceiver", "forwarded"];
  const numbers = ["comparator", "reduced", "applied", "arrayLike", "appliedArrayLike", "spreadArray", "appliedArray"];

  for (const name of [...strings, ...numbers]) {
    it(`never keeps a stale value: ${name}`, async () => {
      const { rep, findings, mismatches } = await explore("resume-natives.ts", name, {
        resume: true,
        verifyResumes: 1,
        checkpointInterval: 1,
        mutate: false,
      });
      expect(findings).toEqual([]);
      expect(mismatches).toEqual([]);
      expect(rep.resume!.errors).toBe(0);
      // pins refuse unsound resumes, not all of them
      expect(rep.resume!.resumed).toBeGreaterThan(0);
    });
  }

  it("pins nothing for natives that only move values", async () => {
    const s = await Session.create({ file: ex("resume-natives.ts"), exportName: "moved", ledgerDir: tmp() });
    try {
      const run = await s.runInput(["ab", 3, 0]);
      expect(run.status).toBe("return");
      expect(run.sym!.pins ?? []).toEqual([]);
    } finally {
      await s.close();
    }
  });
});

describe("resume", () => {
  it("recomputes values held in objects, arrays, closures and promises", async () => {
    const { rep, findings, mismatches } = await explore("resume.ts", "stateful", {
      resume: true,
      verifyResumes: 1,
      checkpointInterval: 1,
    });
    expect(findings).toEqual(["planted: all state consistent"]);
    expect(rep.resume!.resumed).toBeGreaterThan(0);
    expect(rep.resume!.verified).toBe(rep.resume!.resumed);
    expect(mismatches).toEqual([]);
    expect(rep.resume!.errors).toBe(0);
  });

  it("refuses checkpoints inside native callbacks", async () => {
    const s = await Session.create({ file: ex("resume.ts"), exportName: "viaMap", ledgerDir: tmp(), resume: true, checkpointInterval: 1 });
    try {
      await s.explore({ maxRuns: 30 });
      expect(s.unmodeled().some((e) => e.kind === "checkpoint-refused")).toBe(true);
      expect(s.coverageSummary().sidesCovered).toBe(4);
    } finally {
      await s.close();
    }
  });

  for (const [file, exp, mock] of [
    ["classify.ts", "quote"],
    ["strings.ts", "parseDuration"],
    ["orders.ts", "orderTotal"],
    ["pricing/checkout.ts", "checkout", ["pricing/limits.ts", "loadLimits"]],
  ] as [string, string, [string, string]?][]) {
    it(`matches re-running on ${exp}`, async () => {
      const off = await explore(file, exp, { resume: false }, mock);
      const on = await explore(file, exp, { resume: true, verifyResumes: 1, checkpointInterval: 2 }, mock);
      expect(on.findings).toEqual(off.findings);
      expect(on.rep.coverage).toEqual(off.rep.coverage);
      expect(on.rep.resume!.resumed).toBeGreaterThan(0);
      expect(on.mismatches).toEqual([]);
      expect(on.rep.resume!.errors).toBe(0);
    });
  }

  // a read has a shadow only inside the string: no resumed run may move one
  // past the end or back
  for (const [exp, first] of [
    ["readCharCode"],
    ["readAt"],
    ["readIndex"],
    // start inside the string, so states hold reads that later inputs shorten
    ["readConstant", ["abcd"]],
  ] as [string, unknown[]?][]) {
    it(`matches re-running on ${exp}, reading past the end of a string`, async () => {
      const o: Partial<SessionOptions> = { resume: true, verifyResumes: 1, checkpointInterval: 1, mutate: false };
      const { rep, mismatches } = await explore("resume.ts", exp, o, undefined, first);
      expect(mismatches).toEqual([]);
      expect(rep.resume!.resumed).toBeGreaterThan(0);
      expect(rep.resume!.errors).toBe(0);
      expect(rep.coverage.sidesCovered).toBe(rep.coverage.sidesTotal);
    });
  }

  // no resumed run may change a string after a read of it that has no shadow
  for (const exp of ["readKey", "readLengthKey", "readDestructured", "readForIn"]) {
    it(`matches re-running on ${exp}, reading a string without a shadow`, async () => {
      const o: Partial<SessionOptions> = { resume: true, verifyResumes: 1, checkpointInterval: 1, mutate: false };
      const { rep, mismatches } = await explore("resume.ts", exp, o, undefined, ["abcd"]);
      expect(mismatches).toEqual([]);
      expect(rep.resume!.resumed).toBeGreaterThan(0);
      expect(rep.resume!.errors).toBe(0);
      expect(rep.coverage.sidesCovered).toBe(rep.coverage.sidesTotal);
    });
  }

  it("pins no whole string for a method lookup or a read that keeps a shadow", async () => {
    const s = await Session.create({ file: ex("resume.ts"), exportName: "lookUp", ledgerDir: tmp() });
    try {
      const run = await s.runInput(["ab"]);
      expect(run.value).toBe(true);
      // the one pin keeps s[1] inside the string
      const { pins = [], nodes } = run.sym!;
      expect(pins.map(([, node]) => (nodes[node] || undefined)?.[0])).toEqual([SymOp.SNE]);
    } finally {
      await s.close();
    }
  });

  it("is faster with an expensive prefix, and auto mode keeps it on", async () => {
    // mutants always run from the start: leave their time out of the comparison
    const off = await explore("deep.ts", "pipeline", { resume: false, mutate: false });
    const on = await explore("deep.ts", "pipeline", { resume: "auto", mutate: false });
    expect(on.findings).toEqual(["planted: deep"]);
    expect(on.rep.resume!.active).toBe(true);
    expect(on.rep.runMs).toBeLessThan(off.rep.runMs * 0.6);
  });

  it("auto mode turns itself off when resuming does not pay", async () => {
    const { rep } = await explore("classify.ts", "quote", { resume: "auto" });
    expect(rep.resume!.active).toBe(false);
    expect(rep.coverage.sidesCovered).toBe(rep.coverage.sidesTotal);
  });
});
