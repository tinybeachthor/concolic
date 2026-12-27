#!/usr/bin/env node
// concolic ci [--config concolic.config.json] [--base origin/main] [--budget seconds]
//             [--junit file.xml] [--metrics file.prom] [--workers n|auto] [--no-mutate]
//             [--no-compare]
// concolic lint [--config concolic.config.json] [--base origin/main]
import { appendFileSync, writeFileSync } from "node:fs";
import { configPath, loadConfig, runCi } from "./ci.ts";
import { junit, markdown } from "./report.ts";
import { runLint } from "./lint.ts";

const [cmd, ...rest] = process.argv.slice(2);
const flag = (name: string) => {
  const i = rest.indexOf(name);
  return i >= 0 ? rest[i + 1] : undefined;
};

if (cmd !== "ci" && cmd !== "lint") {
  console.error("usage: concolic ci [--config file] [--base ref] [--budget seconds] [--junit file] [--metrics file] [--workers n|auto] [--no-mutate] [--no-compare]\n       concolic lint [--config file] [--base ref]");
  process.exit(2);
}

try {
  const root = process.cwd();
  const config = loadConfig(configPath(root, flag("--config")));
  if (cmd === "lint") {
    const r = await runLint({ config, root, base: flag("--base"), log: (l) => console.error(l) });
    process.stdout.write(r.text);
    process.exit(r.failed ? 1 : 0);
  }
  const workers = flag("--workers");
  if (workers) config.workers = workers === "auto" ? "auto" : Number(workers);
  if (rest.includes("--no-mutate")) config.mutate = false;
  if (rest.includes("--no-compare")) config.compare = false;
  const report = await runCi({
    config,
    root,
    base: flag("--base"),
    budgetSeconds: flag("--budget") ? Number(flag("--budget")) : undefined,
    metricsFile: flag("--metrics") ?? process.env.CONCOLIC_METRICS_FILE,
    log: (l) => console.error(l),
  });
  const md = markdown(report);
  process.stdout.write(md);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, md);
  const j = flag("--junit");
  if (j) writeFileSync(j, junit(report));
  process.exit(report.failed ? 1 : 0);
} catch (e) {
  console.error((e as Error).message);
  process.exit(2);
}
