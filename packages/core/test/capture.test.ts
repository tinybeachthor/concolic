import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { captureTests, type CaptureReport } from "../src/index.ts";

const dir = (name: string) => fileURLToPath(new URL(`./fixtures/capture/${name}`, import.meta.url));

async function capture(name: string): Promise<CaptureReport> {
  const root = dir(name);
  const file = `${root}/src/target.ts`;
  return captureTests({
    root,
    targets: [
      { file, exportName: "inc" },
      { file, exportName: "default" },
      { file, exportName: "later" },
    ],
  });
}

/** first arguments of a target's calls, sorted */
const firsts = (r: CaptureReport, target: number) => r.targets[target]!.calls.map((c) => c.args[0] as number).sort((a, b) => a - b);
const call = (r: CaptureReport, target: number, first: unknown) =>
  r.targets[target]!.calls.find((c) => JSON.stringify(c.args[0]) === JSON.stringify(first))!;

function common(r: CaptureReport, runner: "vitest" | "node"): void {
  expect(r.errors).toEqual([]);
  expect(r.runners).toEqual([runner]);
  expect(call(r, 0, 1)).toMatchObject({ outcome: { status: "return" }, direct: true, test: expect.stringContaining("adds") });
  expect(call(r, 0, -1)).toMatchObject({ outcome: { status: "throw", name: "RangeError", message: "negative" }, direct: true });
  // caught by the code between the test and the target
  expect(call(r, 0, -5)).toMatchObject({ outcome: { status: "throw" }, direct: false });
  // failing tests and unrepresentable arguments
  expect(call(r, 0, 7)).toBeUndefined();
  expect(r.targets[0]!.skipped["call of a failing test"]).toBeGreaterThan(0);
  expect(r.targets[1]!.skipped).toEqual({ "not representable: argument 1.v: a Date": 1 });
  // arguments as they were before the call, undefined marked
  expect(r.targets[1]!.calls.map((c) => c.args)).toEqual([[{ k: "a", v: { $undefined: true } }, [1]]]);
  expect(call(r, 2, "x").outcome).toEqual({ status: "return" });
  expect(call(r, 2, "").outcome).toMatchObject({ status: "throw", name: "Error", message: "empty" });
}

describe("captureTests", () => {
  it("records the calls of passing Vitest tests, across projects", async () => {
    const r = await capture("vitest");
    common(r, "vitest");
    // 100 is made outside a test, in a file with a failing test
    expect(firsts(r, 0)).toEqual([-5, -1, 1, 2, 3, 51, 52, 1000]);
    expect(call(r, 0, 51).test).toContain("concurrent a");
    expect(call(r, 0, 52).test).toContain("concurrent b");
    expect(r.testFiles.map((f) => f.split("/").pop()).sort()).toEqual(["other.test.ts", "target.test.ts"]);
    expect(r.tests.failed).toBeGreaterThan(0);
  });

  it("records the calls of passing node:test tests", async () => {
    const r = await capture("node");
    common(r, "node");
    expect(firsts(r, 0)).toEqual([-5, -1, 1, 2, 3, 20, 500, 501]);
    expect(call(r, 0, 20).test).toContain("inner");
    expect(call(r, 0, 500).test).toContain("outside tests");
  });

  it("seeds a wrapper from calls to another function", async () => {
    const root = dir("node");
    const r = await captureTests({
      root,
      targets: [{ file: `${root}/src/caller.ts`, exportName: "safeInc", from: { file: `${root}/src/target.ts`, exportName: "inc" } }],
    });
    expect(r.targets[0]!.exportName).toBe("safeInc");
    expect(r.targets[0]!.calls.length).toBeGreaterThan(3);
  });

  it("stops tests that run too long", async () => {
    const root = dir("node");
    const r = await captureTests({ root, targets: [{ file: `${root}/src/target.ts`, exportName: "inc" }], timeoutMs: 1 });
    expect(r.errors.join()).toContain("stopped after 1 ms");
  });
});
