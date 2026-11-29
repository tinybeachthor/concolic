import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runCi, type CiConfig } from "../src/ci.ts";
import { loadCorpus } from "../src/corpus.ts";
import { markdown } from "../src/report.ts";

const TARGET = `export function ship(code: string, qty: number): number {
  if (!code.startsWith("shipment:") || code.length !== 30) return 0;
  if (qty < 1) throw new RangeError("quantity");
  if (qty === 4000321) throw new Error("planted: quantity");
  return qty;
}
`;

const TESTS = `import assert from "node:assert/strict";
import { test } from "node:test";
import { ship } from "../ship.ts";

const code = "shipment:abcdefghijklmnopqrstu";

test("ships", () => assert.equal(ship(code, 2), 2));
test("needs a quantity", () => assert.throws(() => ship(code, 0), RangeError));
`;

describe("concolic ci with tests", () => {
  it("seeds from the tests, keeps their inputs out of the corpus and expects what they assert", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "concolic-ci-tests-"));
    mkdirSync(path.join(root, "test"));
    writeFileSync(path.join(root, "package.json"), `{ "type": "module" }`);
    writeFileSync(path.join(root, "ship.ts"), TARGET);
    writeFileSync(path.join(root, "test", "ship.test.ts"), TESTS);
    const config: CiConfig = { targets: ["ship.ts#ship"], budgetSeconds: 20, tests: true };
    expect(30).toBe("shipment:abcdefghijklmnopqrstu".length);

    const report = await runCi({ config, root });
    const [t] = report.targets;
    expect(t!.error).toBeUndefined();
    expect(t!.seeds).toContain("seeds: 2 from tests");
    expect(t!.failing.map((f) => f.message)).toEqual(["planted: quantity"]);
    expect(t!.other.map((f) => [f.message, f.triage])).toContainEqual(["quantity", "expected"]);
    expect(markdown(report)).toContain("2 from tests");

    const corpus = loadCorpus(path.join(root, ".concolic", "corpus", "ship.ts#ship.jsonl"));
    expect(corpus.map((c) => c.args[1])).not.toContain(2);
    expect(corpus.map((c) => c.args[1])).toContain(4000321);
  });

  it("goes on when the tests cannot run", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "concolic-ci-broken-"));
    writeFileSync(path.join(root, "package.json"), `{ "type": "module" }`);
    writeFileSync(path.join(root, "ship.ts"), TARGET);
    const logs: string[] = [];
    const report = await runCi({ config: { targets: ["ship.ts#ship"], budgetSeconds: 5, tests: { runner: "vitest", timeoutSeconds: 0.001 } }, root, log: (l) => logs.push(l) });
    expect(report.targets[0]!.error).toBeUndefined();
    expect(report.targets[0]!.runs).toBeGreaterThan(0);
    expect(logs.join("\n")).toContain("tests:");
  });
});
