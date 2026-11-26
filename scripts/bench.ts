// Measures fork-per-run throughput of the ccrun zygote.
//   node scripts/bench.ts [runs] [poolSize]
import os from "node:os";
import { fileURLToPath } from "node:url";
import { ZygotePool } from "../packages/core/src/index.ts";
import { bundleTarget } from "../packages/frontend/src/index.ts";

const runs = Number(process.argv[2] ?? 5000);
const sizes = process.argv[3] ? [Number(process.argv[3])] : [1, Math.max(1, Math.floor(os.availableParallelism() / 2)), os.availableParallelism()];
const file = fileURLToPath(new URL("../examples/basic.ts", import.meta.url));
const { bundlePath } = await bundleTarget({ file, exportName: "classify" });

for (const size of sizes) {
  const pool = await ZygotePool.start(bundlePath, size);
  // keep a bounded number of runs in flight per zygote
  const inflight = size * 8;
  let next = 0;
  let hostMs = 0;
  const t0 = performance.now();
  await Promise.all(
    Array.from({ length: inflight }, async () => {
      while (next < runs) {
        const i = next++;
        const r = await pool.run({ args: [(i % 2001) - 500] });
        hostMs += r.ms;
      }
    }),
  );
  const wall = performance.now() - t0;
  console.log(
    `pool=${String(size).padStart(2)}  ${runs} runs in ${wall.toFixed(0)} ms  ` +
      `→ ${((runs / wall) * 1000).toFixed(0)} runs/s  (mean host fork→exit ${(hostMs / runs).toFixed(3)} ms)`,
  );
  await pool.close();
}
