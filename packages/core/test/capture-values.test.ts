// How the capture runtime writes arguments down.
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

describe("captured arguments", () => {
  it("keeps Dates, Maps and Sets, but not their subclasses", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "concolic-capture-values-"));
    process.env.CONCOLIC_CAPTURE = JSON.stringify({ dir });
    const runtime = await import("../src/capture/runtime.mjs" as string);
    delete process.env.CONCOLIC_CAPTURE;
    const here = fileURLToPath(import.meta.url);
    const f = runtime.wrap((..._args: unknown[]) => 1, 0, () => ({ test: "t", file: here }));
    class Table extends Map {}
    f(new Date(5), new Date(NaN), new Map([["a", new Set([1])]]));
    f(new Table());
    const lines = readdirSync(dir).flatMap((n) => readFileSync(path.join(dir, n), "utf8").trim().split("\n").map((l) => JSON.parse(l)));
    expect(lines[0].args).toEqual([{ $date: 5 }, { $date: null }, { $map: [["a", { $set: [1] }]] }]);
    expect(lines[1].why).toBe("argument 1: a Table");
  });
});
