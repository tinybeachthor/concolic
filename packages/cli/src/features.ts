// Which language features of a target's code (see core's features.ts) are new
// since the base, and which of those the config fails the job on.
import {
  applyAllows,
  eventHits,
  matchesRule,
  ruleById,
  scanSources,
  Session,
  type ChangedLines,
  type FeatureHit,
} from "../../core/src/index.ts";
import path from "node:path";

export interface FeatureConfig {
  /** rules (or `rule:detail`) that fail the job on a changed line */
  fail?: string[];
  /** rules (or `rule:detail`) left out of reports */
  ignore?: string[];
}

export interface FeatureReport {
  /** hits on lines changed since the base */
  added: FeatureHit[];
  /** the ones of `added` that fail the job */
  failing: FeatureHit[];
  /** hits on other lines, counted by rule */
  existing: Record<string, number>;
}

/** what the sources and types show, plus what the session's runs have reported */
export function featureHits(s: Session, target: { file: string; exportName: string }): FeatureHit[] {
  return applyAllows([...scanSources(s.sources()), ...eventHits(s.unmodeled(), target)]);
}

const isChanged = (h: FeatureHit, changed: ChangedLines | undefined) => {
  const src = h.source;
  if (!src) return false;
  return (changed?.get(src.file) ?? []).some(([a, b]) => src.line <= b && (src.endLine ?? src.line) >= a);
};

export function featureReport(hits: FeatureHit[], changed: ChangedLines | undefined, config: FeatureConfig = {}): FeatureReport {
  const out: FeatureReport = { added: [], failing: [], existing: {} };
  for (const h of hits) {
    if (config.ignore?.some((p) => matchesRule(p, h))) continue;
    if (!isChanged(h, changed)) {
      out.existing[h.rule] = (out.existing[h.rule] ?? 0) + 1;
      continue;
    }
    out.added.push(h);
    if (!h.allowed && config.fail?.some((p) => matchesRule(p, h))) out.failing.push(h);
  }
  return out;
}

export function describeHit(h: FeatureHit, root: string): string {
  const src = h.source;
  const at = src ? `${path.relative(root, src.file)}:${src.line}` : "?";
  return `${h.rule} \`${h.detail}\` at ${at}`;
}

/** markdown lines for one target's report; empty if there is nothing to say */
export function featureLines(target: string, f: FeatureReport, root: string): string[] {
  const existing = Object.entries(f.existing).map(([rule, n]) => `${rule} ${n}`);
  if (!f.added.length && !existing.length) return [];
  const lines = ["", `### \`${target}\`: features that limit exploration`, ""];
  for (const h of f.added) {
    const state = f.failing.includes(h) ? "**fails**" : h.allowed ? `allowed: ${h.allowed}` : "new";
    lines.push(`- ${describeHit(h, root)} (${state})`);
  }
  for (const id of new Set(f.added.filter((h) => !h.allowed).map((h) => h.rule))) {
    const r = ruleById(id);
    lines.push(`- ${id}: ${r.why}. Instead: ${r.fix}.`);
  }
  if (existing.length) lines.push(`- on unchanged lines: ${existing.join(", ")}`);
  return lines;
}
