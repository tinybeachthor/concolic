// Compares exploration with and without resuming from suspended states.
//   node scripts/bench-resume.ts [file] [export]
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Session } from "../packages/core/src/index.ts";

const file = process.argv[2] ?? "examples/deep.ts";
const exportName = process.argv[3] ?? "pipeline";

for (const resume of [false, "auto"] as const) {
  const s = await Session.create({
    file,
    exportName,
    resume,
    ledgerDir: mkdtempSync(path.join(tmpdir(), "cc-bench-")),
  });
  const rep = await s.explore({ maxRuns: 500 });
  const meanRun = rep.runMs / Math.max(1, rep.runs);
  console.log(
    `resume=${resume ? "auto" : "off "}  runs=${rep.runs}  total=${rep.elapsedMs.toFixed(0)} ms  ` +
      `run time=${rep.runMs.toFixed(0)} ms (mean ${meanRun.toFixed(2)} ms)  solver calls=${rep.solverCalls}  ` +
      `coverage=${rep.coverage.sidesCovered}/${rep.coverage.sidesTotal}  findings=${rep.newFindings.length}` +
      (resume && rep.resume
        ? `  resumed=${rep.resume.resumed} fallbacks=${rep.resume.fallbacks} active=${rep.resume.active}` +
          ` (fresh ${rep.resume.freshMs.toFixed(2)} ms vs resumed ${rep.resume.resumedMs.toFixed(2)} ms)`
        : ""),
  );
  await s.close();
}
