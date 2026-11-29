import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { runCi, type CiConfig } from "../src/ci.ts";
import { parseUnifiedDiff } from "../src/diff.ts";
import { junit, markdown } from "../src/report.ts";

const LIMITS = `export function limit(n: number): number {
  if (n > 100) return 100;
  return n;
}
`;

const PARSE_V1 = `export function parse(s: string, n: number): number {
  if (s.startsWith("#")) return 0;
  if (n > 10) return n * 2;
  return n;
}
`;

// the change under review adds a branch with a bug
const PARSE_V2 = `export function parse(s: string, n: number): number {
  if (s.startsWith("#")) return 0;
  if (n > 10) return n * 2;
  if (s === "boom" && n === 7) throw new Error("planted: boom");
  return n;
}
`;

// split is not modeled: only a mutated input gets past it
const SPLIT = `export function run(line: string): number {
  if (line.split(":").length > 1) throw new Error("planted: split");
  return 0;
}
`;

/** a project with one target and no corpus yet */
function project(config: CiConfig): string {
  const root = mkdtempSync(path.join(tmpdir(), "concolic-ci-"));
  writeFileSync(path.join(root, "split.ts"), SPLIT);
  writeFileSync(path.join(root, "concolic.config.json"), JSON.stringify(config));
  return root;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" },
  });
}

describe("diff parsing", () => {
  it("reads changed line ranges, marking pure deletions", () => {
    const d = [
      "diff --git a/src/a.ts b/src/a.ts",
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -3,0 +4,2 @@",
      "@@ -10,2 +12 @@",
      "@@ -20,3 +21,0 @@",
    ].join("\n");
    expect(parseUnifiedDiff(d, "/r").get("/r/src/a.ts")).toEqual([
      [4, 5],
      [12, 12],
      [21, 21],
    ]);
  });
});

describe("concolic ci", () => {
  it("explores new targets, then only changed code, and fails on a new bug", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "concolic-ci-"));
    git(root, "init", "-q", "-b", "main");
    writeFileSync(path.join(root, "parse.ts"), PARSE_V1);
    writeFileSync(path.join(root, "limits.ts"), LIMITS);
    const config: CiConfig = { targets: ["parse.ts#parse", "limits.ts#limit"], budgetSeconds: 40, base: "main", workers: 2 };
    writeFileSync(path.join(root, "concolic.config.json"), JSON.stringify(config));
    git(root, "add", ".");
    git(root, "commit", "-q", "-m", "base");

    // first run on main: no corpus yet, both targets are explored in full
    const first = await runCi({ config, root });
    expect(first.targets.map((t) => t.mode)).toEqual(["new", "new"]);
    expect(first.failed).toBe(false);
    expect(first.targets.every((t) => t.corpusOut > 0)).toBe(true);

    // a branch changes parse(): only that target is explored, near the change
    git(root, "checkout", "-q", "-b", "feature");
    writeFileSync(path.join(root, "parse.ts"), PARSE_V2);
    git(root, "commit", "-q", "-am", "change");
    const second = await runCi({ config, root });
    const [parse, limits] = second.targets;
    expect(parse!.mode).toBe("changed");
    expect(parse!.focus).toEqual(["parse.ts:4-4"]);
    expect(parse!.failing.map((f) => f.message)).toEqual(["planted: boom"]);
    expect(limits!.mode).toBe("unchanged");
    expect(limits!.corpusIn).toBe(first.targets[1]!.corpusOut);
    expect(second.failed).toBe(true);

    expect(markdown(second)).toContain("planted: boom");
    expect(junit(second)).toMatch(/<testsuite name="concolic" tests="2" failures="1"/);
  });

  const split: CiConfig = { targets: ["split.ts#run"], budgetSeconds: 20 };

  it("mutates inputs unless the config says not to", async () => {
    const messages = async (config: CiConfig) => {
      const report = await runCi({ config, root: project(config) });
      return report.targets[0]!.failing.map((f) => f.message);
    };
    expect(await messages(split)).toEqual(["planted: split"]);
    expect(await messages({ ...split, mutate: false })).toEqual([]);
  });

  it("takes --no-mutate on the command line", () => {
    const main = fileURLToPath(new URL("../src/main.ts", import.meta.url));
    const status = (...flags: string[]) => spawnSync(process.execPath, [main, "ci", ...flags], { cwd: project(split), encoding: "utf8" }).status;
    expect(status()).toBe(1);
    expect(status("--no-mutate")).toBe(0);
  });
});
