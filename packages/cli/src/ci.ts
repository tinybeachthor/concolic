// CI mode: replay each target's stored corpus, explore the code changed since
// the base revision (or the whole target when it has no corpus yet), keep
// the inputs that added coverage, and report findings.
import { existsSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { pushMetrics, refineSummary, Session, writeMetricsFile, type Finding, type V8Verdict } from "../../core/src/index.ts";
import { corpusFile, loadCorpus, minimizeCorpus, saveCorpus } from "./corpus.ts";
import { changedLines, mergeRanges, type ChangedLines } from "./diff.ts";

export interface CiConfig {
  /** "file#export" or { file, export } (paths relative to the config) */
  targets: (string | { file: string; export: string })[];
  /** wall-clock budget for all targets (default 300) */
  budgetSeconds?: number;
  /** git revision to diff against (default origin/main) */
  base?: string;
  /** per session (default "auto") */
  workers?: number | "auto";
  /**
   * once solving stalls, also explore with random changes of earlier inputs
   * (default true); false stops sooner and keeps smaller corpora
   */
  mutate?: boolean;
  /** V8 verdicts that fail the job (default confirmed, message-differs) */
  failOn?: V8Verdict[];
}

export interface CiOptions {
  config: CiConfig;
  /** directory the config's paths are relative to; also where .concolic lives */
  root: string;
  base?: string;
  budgetSeconds?: number;
  metricsFile?: string;
  log?: (line: string) => void;
}

export type TargetMode = "new" | "changed" | "unchanged";

export interface TargetReport {
  target: string;
  mode: TargetMode;
  /** changed regions explored, as file:first-last */
  focus: string[];
  corpusIn: number;
  corpusOut: number;
  runs: number;
  elapsedMs: number;
  coverage: { sidesCovered: number; sidesTotal: number };
  /** findings hit in this run that fail the job */
  failing: Finding[];
  /** other findings hit (triaged expected/ignored, or not confirmed on V8) */
  other: Finding[];
  error?: string;
  /** how much solving the refinement pass spared (see core's refine.ts) */
  refinement?: string;
}

export interface CiReport {
  targets: TargetReport[];
  elapsedMs: number;
  failed: boolean;
}

export function loadConfig(file: string): CiConfig {
  const cfg = JSON.parse(readFileSync(file, "utf8")) as CiConfig;
  if (!Array.isArray(cfg.targets) || !cfg.targets.length) throw new Error(`${file}: "targets" must be a non-empty array`);
  return cfg;
}

function parseTarget(t: CiConfig["targets"][number], root: string): { file: string; exportName: string } {
  if (typeof t === "string") {
    const i = t.lastIndexOf("#");
    if (i < 0) throw new Error(`target ${t}: expected file#export`);
    return { file: path.resolve(root, t.slice(0, i)), exportName: t.slice(i + 1) };
  }
  return { file: path.resolve(root, t.file), exportName: t.export };
}

export async function runCi(opts: CiOptions): Promise<CiReport> {
  // git and source maps report resolved paths (e.g. macOS /var -> /private/var)
  const o = { ...opts, root: realpathSync(opts.root) };
  const log = o.log ?? (() => {});
  const t0 = performance.now();
  const budgetMs = (o.budgetSeconds ?? o.config.budgetSeconds ?? 300) * 1000;
  const failOn = new Set<V8Verdict>(o.config.failOn ?? ["confirmed", "message-differs"]);
  const dot = path.join(o.root, ".concolic");
  let changed: ChangedLines | undefined;
  try {
    changed = changedLines(o.base ?? o.config.base ?? "origin/main", o.root);
  } catch (e) {
    log(`git diff failed (${(e as Error).message.split("\n")[0]}): exploring every target in full`);
  }

  // open every target and replay its corpus first, so the budget can go to
  // the targets that need exploring
  const targets = o.config.targets.map((t) => parseTarget(t, o.root));
  const work: { s?: Session; report: TargetReport; ranges: { file: string; startLine: number; endLine: number }[]; corpus: string }[] = [];
  for (const t of targets) {
    const name = `${path.relative(o.root, t.file)}#${t.exportName}`;
    const corpus = corpusFile(path.join(dot, "corpus"), name);
    const report: TargetReport = {
      target: name,
      mode: "unchanged",
      focus: [],
      corpusIn: 0,
      corpusOut: 0,
      runs: 0,
      elapsedMs: 0,
      coverage: { sidesCovered: 0, sidesTotal: 0 },
      failing: [],
      other: [],
    };
    const tt = performance.now();
    try {
      const s = await Session.create({
        file: t.file,
        exportName: t.exportName,
        ledgerDir: path.join(dot, "ledger"),
        cacheDir: path.join(dot, "cache"),
        workers: o.config.workers ?? "auto",
        mutate: o.config.mutate,
      });
      const inputs = loadCorpus(corpus);
      report.corpusIn = inputs.length;
      for (const inp of inputs) await s.runInput(inp);
      const ranges: { file: string; startLine: number; endLine: number }[] = [];
      for (const f of s.sources()) {
        for (const [a, b] of mergeRanges(changed?.get(f) ?? [])) ranges.push({ file: f, startLine: a, endLine: b });
      }
      report.mode = !inputs.length || !changed ? "new" : ranges.length ? "changed" : "unchanged";
      report.focus = ranges.map((r) => `${path.relative(o.root, r.file)}:${r.startLine}-${r.endLine}`);
      work.push({ s, report, ranges, corpus });
    } catch (e) {
      report.error = (e as Error).message;
      work.push({ report, ranges: [], corpus });
    }
    report.elapsedMs += performance.now() - tt;
  }

  // split what is left of the budget by weight: whole new targets count 2,
  // each changed region 1
  const weight = (w: (typeof work)[number]) => (w.report.mode === "new" ? 2 : w.report.mode === "changed" ? w.ranges.length : 0);
  let weights = work.reduce((a, w) => a + weight(w), 0);
  for (const w of work) {
    const s = w.s;
    if (!s) continue;
    const tt = performance.now();
    const share = weight(w) ? Math.max(0, budgetMs - (performance.now() - t0)) * (weight(w) / weights) : 0;
    weights -= weight(w);
    try {
      if (w.report.mode === "new") {
        log(`${w.report.target}: exploring (no corpus yet), ${Math.round(share / 1000)} s`);
        await s.explore({ stopWhen: "plateau", timeMs: share, maxRuns: 1_000_000 });
      } else if (w.report.mode === "changed") {
        for (const r of w.ranges) {
          const per = share / w.ranges.length;
          log(`${w.report.target}: exploring ${path.relative(o.root, r.file)}:${r.startLine}-${r.endLine}, ${Math.round(per / 1000)} s`);
          s.setFocus(r);
          await s.explore({ stopWhen: "plateau", timeMs: per, maxRuns: 1_000_000 });
        }
        s.setFocus(undefined);
      } else log(`${w.report.target}: unchanged, corpus replayed`);
      // findings hit only by corpus replay have not been checked on V8 yet
      for (const f of s.findings()) if (f.firstRun >= 0 && !f.v8 && s.opts.replayOnV8) await s.replayFinding(f.id);
      const hit = s.findings().filter((f) => f.firstRun >= 0);
      w.report.failing = hit.filter((f) => (f.triage === "new" || f.triage === "bug") && f.v8 && failOn.has(f.v8.verdict));
      w.report.other = hit.filter((f) => !w.report.failing.includes(f));
      const kept = minimizeCorpus(s);
      saveCorpus(w.corpus, kept);
      w.report.corpusOut = kept.length;
      w.report.runs = s.runs.length;
      w.report.coverage = s.coverageSummary();
      if (s.solverStats.refine.queries) {
        w.report.refinement = refineSummary(s.solverStats.refine);
        log(`${w.report.target}: ${w.report.refinement}`);
      }
    } catch (e) {
      w.report.error = (e as Error).message;
    } finally {
      await s.close();
    }
    w.report.elapsedMs += performance.now() - tt;
  }

  if (o.metricsFile) await writeMetricsFile(o.metricsFile);
  const gw = process.env.CONCOLIC_PUSHGATEWAY;
  if (gw) {
    try {
      await pushMetrics(gw, "concolic-ci");
    } catch (e) {
      log(`pushgateway: ${(e as Error).message}`);
    }
  }
  const reports = work.map((w) => w.report);
  return { targets: reports, elapsedMs: performance.now() - t0, failed: reports.some((r) => r.failing.length || r.error) };
}

export function configPath(root: string, given?: string): string {
  const p = path.resolve(root, given ?? "concolic.config.json");
  if (!existsSync(p)) throw new Error(`no config at ${p}`);
  return p;
}
