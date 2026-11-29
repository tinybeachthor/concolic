// Input corpus per target: the inputs that added coverage or findings, kept
// between CI runs and replayed first.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { RunInput, Session } from "../../core/src/index.ts";

export function corpusFile(dir: string, target: string): string {
  return path.join(dir, `${target.replace(/[\\/:]/g, "__")}.jsonl`);
}

export function loadCorpus(file: string): RunInput[] {
  if (!existsSync(file)) return [];
  const out: RunInput[] = [];
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line) continue;
    try {
      out.push(JSON.parse(line) as RunInput);
    } catch {
      // a torn line from an interrupted write
    }
  }
  return out;
}

/**
 * Greedy minimization over the session's runs in order: a run is kept if it
 * covered a branch side no earlier kept run did, or first hit a finding. With
 * mutation, sides taken on data that is not an input count too.
 */
export function minimizeCorpus(s: Session): RunInput[] {
  const firsts = new Set(s.findings().map((f) => f.firstRun));
  const covered = new Set<string>();
  const out: RunInput[] = [];
  const edges = new Set<number>();
  for (const r of s.runs) {
    // a seed's input lives in the tests or the schema: its coverage counts,
    // but it is not stored
    let adds = !r.seed && firsts.has(r.id);
    for (const e of (s.opts.mutate && r.sym?.cov) || []) {
      if (!edges.has(e)) {
        edges.add(e);
        adds ||= !r.seed;
      }
    }
    for (const [site, taken] of r.decisions) {
      const k = `${site}|${taken}`;
      if (!covered.has(k)) {
        covered.add(k);
        adds ||= !r.seed;
      }
    }
    if (adds) out.push(r.input);
  }
  return out;
}

export function saveCorpus(file: string, inputs: RunInput[]): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, inputs.map((x) => JSON.stringify(x)).join("\n") + (inputs.length ? "\n" : ""));
}
