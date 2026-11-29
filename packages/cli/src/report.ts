// CI output: a markdown summary and JUnit XML (one test case per target).
import type { Finding } from "../../core/src/index.ts";
import type { CiReport, TargetReport } from "./ci.ts";

const where = (f: Finding) => (f.location ? `${f.location.file.split("/").slice(-2).join("/")}:${f.location.line}` : "");
const describe = (f: Finding) => `${f.name ?? f.kind}: ${f.message ?? ""}`;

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
    if (!t.failing.length) return `  <testcase classname="concolic" name="${xml(t.target)}" time="${time}"/>`;
    const body = t.failing.map((f) => `${describe(f)} at ${where(f)}\ninput: ${JSON.stringify(f.args)}`).join("\n\n");
    return `  <testcase classname="concolic" name="${xml(t.target)}" time="${time}"><failure message="${xml(`${t.failing.length} finding(s)`)}">${xml(body)}</failure></testcase>`;
  });
  const failures = r.targets.filter((t) => t.failing.length).length;
  const errors = r.targets.filter((t) => t.error).length;
  return [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<testsuite name="concolic" tests="${r.targets.length}" failures="${failures}" errors="${errors}" time="${(r.elapsedMs / 1000).toFixed(3)}">`,
    ...cases,
    `</testsuite>`,
    "",
  ].join("\n");
}
