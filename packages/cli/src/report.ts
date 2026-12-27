// CI output: a markdown summary and JUnit XML (one test case per target).
import type { Finding } from "../../core/src/index.ts";
import type { CiReport, TargetReport } from "./ci.ts";
import { describeHit, featureLines } from "./features.ts";

const where = (f: Finding) => (f.location ? `${f.location.file.split("/").slice(-2).join("/")}:${f.location.line}` : "");
const describe = (f: Finding) => `${f.name ?? f.kind}: ${f.message ?? ""}`;
const MAX_SHOWN = 5;

/** a difference from the base revision: where, and what each version returned */
const change = (f: Finding) =>
  `\`${f.v8?.message ?? f.message}\` for input \`${JSON.stringify(f.args)}\`: ${f.v8?.change ? `base ${f.v8.change.base}, now ${f.v8.change.head}` : "see the finding"}`;

/** what the comparison with the base left out, if anything */
function left(c: NonNullable<TargetReport["changes"]>): string {
  const parts = [
    c.unconfirmed && `${c.unconfirmed} not reproduced on Node`,
    c.notCompared && `${c.notCompared} runs timed out or failed`,
    c.reads && `${c.reads} runs read files or the environment`,
  ].filter(Boolean);
  return parts.length ? ` (${parts.join(", ")})` : "";
}

export function markdown(r: CiReport): string {
  const lines = [
    `## Concolic testing: ${r.failed ? "failed" : "passed"}`,
    "",
    "| Target | Mode | Runs | Branch sides | Corpus | Failing | Time |",
    "| --- | --- | --- | --- | --- | --- | --- |",
  ];
  for (const t of r.targets) {
    const mode = t.error ? `error` : t.mode === "changed" ? `changed (${t.focus.length} region${t.focus.length === 1 ? "" : "s"})` : t.mode;
    lines.push(
      `| \`${t.target}\` | ${mode} | ${t.runs} | ${t.coverage.sidesCovered}/${t.coverage.sidesTotal} | ${t.corpusIn} → ${t.corpusOut} | ${t.failing.length} | ${(t.elapsedMs / 1000).toFixed(1)} s |`,
    );
  }
  const seeded = r.targets.filter((t) => t.seeds);
  if (seeded.length) lines.push("", ...seeded.map((t) => `- \`${t.target}\`: ${t.seeds}`));
  const refined = r.targets.filter((t) => t.refinement);
  if (refined.length) lines.push("", ...refined.map((t) => `- \`${t.target}\`: ${t.refinement}`));
  for (const t of r.targets) {
    const c = t.changes;
    if (!c) continue;
    if (c.skipped) lines.push("", `- \`${t.target}\`: not compared with the base: ${c.skipped}`);
    else if (!c.differences.length) lines.push("", `- \`${t.target}\`: same results as ${c.base.slice(0, 10)} on ${c.inputs.run + c.searchRuns} inputs${left(c)}`);
  }
  for (const t of r.targets) {
    const c = t.changes;
    if (!c?.differences.length) continue;
    lines.push(
      "",
      `### \`${t.target}\`: ${c.differences.length} difference${c.differences.length === 1 ? "" : "s"} from ${c.base.slice(0, 10)}${left(c)}`,
      "",
      r.failOnChange ? "Results differ from the base's on these inputs." : "Results differ from the base's on these inputs. Intended changes show up here too: check each is what the change is for.",
      "",
      ...c.differences.slice(0, MAX_SHOWN).map((f) => `- ${change(f)}`),
      ...(c.differences.length > MAX_SHOWN ? [`- and ${c.differences.length - MAX_SHOWN} more`] : []),
    );
  }
  const slow = r.targets.filter((t) => t.slowest);
  if (slow.length) lines.push("", ...slow.map((t) => `- \`${t.target}\`: ${t.slowest}`));
  for (const t of r.targets) if (t.features) lines.push(...featureLines(t.target, t.features, r.root ?? ""));
  for (const t of r.targets) {
    if (t.error) lines.push("", `### \`${t.target}\`: error`, "", "```", t.error, "```");
    if (!t.failing.length) continue;
    lines.push("", `### \`${t.target}\``, "");
    for (const f of t.failing) {
      lines.push(`- **${describe(f)}** at ${where(f)} (V8: ${f.v8?.verdict}), input \`${JSON.stringify(f.args)}\``);
    }
  }
  lines.push("", `Total ${(r.elapsedMs / 1000).toFixed(1)} s.`);
  return lines.join("\n") + "\n";
}

const xml = (s: string) => s.replace(/[<>&"']/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&apos;" })[c]!);

export function junit(r: CiReport): string {
  const cases = r.targets.map((t: TargetReport) => {
    const time = (t.elapsedMs / 1000).toFixed(3);
    if (t.error) return `  <testcase classname="concolic" name="${xml(t.target)}" time="${time}"><error message="${xml(t.error)}"/></testcase>`;
    const changes = r.failOnChange ? (t.changes?.differences ?? []) : [];
    const features = t.features?.failing ?? [];
    if (!t.failing.length && !changes.length && !features.length) return `  <testcase classname="concolic" name="${xml(t.target)}" time="${time}"/>`;
    const body = [
      ...t.failing.map((f) => `${describe(f)} at ${where(f)}\ninput: ${JSON.stringify(f.args)}`),
      ...changes.map((f) => `differs from the base: ${change(f)}`),
      ...features.map((h) => describeHit(h, r.root ?? "")),
    ].join("\n\n");
    return `  <testcase classname="concolic" name="${xml(t.target)}" time="${time}"><failure message="${xml(`${t.failing.length + changes.length + features.length} finding(s)`)}">${xml(body)}</failure></testcase>`;
  });
  const failures = r.targets.filter(
    (t) => t.failing.length || t.features?.failing.length || (r.failOnChange && t.changes?.differences.length),
  ).length;
  const errors = r.targets.filter((t) => t.error).length;
  return [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<testsuite name="concolic" tests="${r.targets.length}" failures="${failures}" errors="${errors}" time="${(r.elapsedMs / 1000).toFixed(3)}">`,
    ...cases,
    `</testsuite>`,
    "",
  ].join("\n");
}
