// Input corpus per target: the inputs that added coverage or findings, kept
// between CI runs and replayed first.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { keptInputs, type RunInput, type Session } from "../../core/src/index.ts";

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
  return keptInputs(s);
}

export function saveCorpus(file: string, inputs: RunInput[]): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, inputs.map((x) => JSON.stringify(x)).join("\n") + (inputs.length ? "\n" : ""));
}
