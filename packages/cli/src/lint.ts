// `concolic lint`: the language features of each target's code, without
// exploring. Only what runs report needs `concolic ci`.
import { realpathSync } from "node:fs";
import path from "node:path";
import { changedLines, Session, type ChangedLines } from "../../core/src/index.ts";
import { parseTarget, type CiConfig } from "./ci.ts";
import { featureHits, featureLines, featureReport } from "./features.ts";

export async function runLint(opts: { config: CiConfig; root: string; base?: string; log?: (line: string) => void }) {
  const root = realpathSync(opts.root);
  const base = opts.base ?? opts.config.base ?? "origin/main";
  let changed: ChangedLines | undefined;
  try {
    changed = changedLines(base, root);
  } catch (e) {
    opts.log?.(`git diff failed (${(e as Error).message.split("\n")[0]}): nothing counts as new`);
  }
  const lines: string[] = [];
  let failed = false;
  for (const t of opts.config.targets.map((t) => parseTarget(t, root))) {
    const name = `${path.relative(root, t.file)}#${t.exportName}`;
    const s = await Session.create({ file: t.file, exportName: t.exportName, cacheDir: path.join(root, ".concolic", "cache") });
    try {
      const report = featureReport(featureHits(s, t), changed, opts.config.features);
      failed ||= report.failing.length > 0;
      lines.push(...featureLines(name, report, root));
    } finally {
      await s.close();
    }
  }
  return { failed, text: `## Concolic lint: ${failed ? "failed" : "passed"}\n${lines.join("\n")}\n` };
}
