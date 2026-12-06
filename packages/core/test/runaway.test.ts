// A run that never ends must not leave the controller a run's worth of data it
// cannot use.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { Session } from "../src/index.ts";

describe("a run that does not end", () => {
  it("sends symbolic data for the decisions it recorded, not for all it computed", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "cc-runaway-"));
    const file = path.join(dir, "spin.ts");
    // every pass branches on the input, then goes on building values from it
    writeFileSync(
      file,
      `export function spin(s: string): number {
  let n = 0;
  let i = 0;
  for (;;) {
    if (s.charCodeAt(i % (s.length + 1)) === 64) n += 2;
    n = n + s.length;
    i = i + 1;
  }
}
`,
    );
    const s = await Session.create({ file, exportName: "spin", resume: false, cacheDir: path.join(dir, ".cache"), runTimeoutMs: 1500 });
    try {
      await s.runInput({ args: ["ab@"], mocks: {} } as never);
      const run = s.runs.at(-1)!;
      expect(run.status).toBe("timeout");
      expect(run.sym!.truncated).toBe(true);
      expect(run.sym!.trace.length).toBe(100_000);
      // it used to build nodes up to the engine's limit of 4 million, whatever
      // the trace held; now it stops with the trace (about 18 nodes a pass here)
      expect(run.sym!.nodes.length).toBeLessThan(3_000_000);
    } finally {
      await s.close();
    }
  }, 60_000);
});
