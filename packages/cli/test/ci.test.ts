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

// normalize is not modeled: only a mutated input gets past it
const SPLIT = `export function run(line: string): number {
  if (line.normalize().split(":").length > 1) throw new Error("planted: split");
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

// the change under review silently doubles what it tripled before: nothing throws
const SCALE_V1 = `export function scale(n: number): number {
  if (n > 10) return n * 2;
  return n;
}
`;
const SCALE_V2 = `export function scale(n: number): number {
  if (n > 10) return n * 3;
  return n;
}
`;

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

  it("reports where results differ from the base's, and fails on that only when asked", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "concolic-ci-"));
    git(root, "init", "-q", "-b", "main");
    writeFileSync(path.join(root, "scale.ts"), SCALE_V1);
    git(root, "add", ".");
    git(root, "commit", "-q", "-m", "base");
    const config: CiConfig = { targets: ["scale.ts#scale"], budgetSeconds: 40, base: "main", workers: 2 };
    const first = await runCi({ config, root });
    // a target with no corpus yet is explored in full: nothing to compare
    expect(first.targets[0]!.mode).toBe("new");
    expect(first.targets[0]!.changes).toBeUndefined();

    git(root, "checkout", "-q", "-b", "feature");
    writeFileSync(path.join(root, "scale.ts"), SCALE_V2);
    git(root, "commit", "-q", "-am", "change");
    const second = await runCi({ config, root });
    const changes = second.targets[0]!.changes!;
    expect(second.targets[0]!.mode).toBe("changed");
    expect(changes.differences.length).toBe(1);
    expect(changes.differences[0]!.args[0]).toBeGreaterThan(10);
    // what the change is for is not a failure
    expect(second.failed).toBe(false);
    expect(markdown(second)).toMatch(/1 difference from/);
    expect(markdown(second)).toMatch(/base \d+, now \d+/);
    expect(junit(second)).not.toContain("<failure");

    const strict = await runCi({ config: { ...config, compare: { fail: true } }, root });
    expect(strict.failed).toBe(true);
    expect(junit(strict)).toMatch(/<failure message="1 finding\(s\)">[^]*differs from the base/);

    const off = await runCi({ config: { ...config, compare: false }, root });
    expect(off.targets[0]!.changes).toBeUndefined();
    expect(markdown(off)).not.toContain("difference");
  });

  it("fails on a blocked feature on changed lines only", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "concolic-ci-"));
    git(root, "init", "-q", "-b", "main");
    // the lookup already there is not the change's to answer for
    const v1 = `const T: Record<string, number> = { a: 1 };
export function price(k: string, j: string): number {
  if (T[k] === 2) return 1;
  return 0;
}
`;
    writeFileSync(path.join(root, "price.ts"), v1);
    git(root, "add", ".");
    git(root, "commit", "-q", "-m", "base");
    const config: CiConfig = {
      targets: ["price.ts#price"],
      budgetSeconds: 30,
      base: "main",
      workers: 1,
      compare: false,
      features: { fail: ["symbolic-key"] },
    };
    const first = await runCi({ config, root });
    expect(first.failed).toBe(false);
    expect(first.targets[0]!.features!.existing["symbolic-key"]).toBe(1);

    git(root, "checkout", "-q", "-b", "feature");
    const v2 = v1.replace("  return 0;", "  if (T[j] === 3) return 2;\n  return 0;");
    writeFileSync(path.join(root, "price.ts"), v2);
    git(root, "commit", "-q", "-am", "change");
    const second = await runCi({ config, root });
    expect(second.targets[0]!.features!.failing.map((h) => h.source!.line)).toEqual([4]);
    expect(second.failed).toBe(true);
    expect(markdown(second)).toMatch(/symbolic-key `string key` at price.ts:4 \(\*\*fails\*\*\)/);
    expect(junit(second)).toMatch(/<failure[^]*symbolic-key/);

    const main = fileURLToPath(new URL("../src/main.ts", import.meta.url));
    writeFileSync(path.join(root, "concolic.config.json"), JSON.stringify(config));
    // lint has no runs, so it cannot see what only runs report
    const lint = spawnSync(process.execPath, [main, "lint"], { cwd: root, encoding: "utf8" });
    expect(lint.status).toBe(0);

    const allowed = v2.replace("  if (T[j]", "  // concolic-allow symbolic-key: two entries, both tested\n  if (T[j]");
    writeFileSync(path.join(root, "price.ts"), allowed);
    git(root, "commit", "-q", "-am", "allow");
    const third = await runCi({ config, root });
    expect(third.targets[0]!.features!.failing).toEqual([]);
    expect(third.failed).toBe(false);
    expect(markdown(third)).toContain("allowed: two entries, both tested");
  });

  it("lints a changed line without exploring", () => {
    const root = mkdtempSync(path.join(tmpdir(), "concolic-lint-"));
    git(root, "init", "-q", "-b", "main");
    writeFileSync(path.join(root, "f.ts"), "export function f(s: string): number {\n  return s.length;\n}\n");
    const config: CiConfig = { targets: ["f.ts#f"], base: "main", features: { fail: ["eval"] } };
    writeFileSync(path.join(root, "concolic.config.json"), JSON.stringify(config));
    git(root, "add", ".");
    git(root, "commit", "-q", "-m", "base");
    const main = fileURLToPath(new URL("../src/main.ts", import.meta.url));
    const lint = () => spawnSync(process.execPath, [main, "lint"], { cwd: root, encoding: "utf8" });
    expect(lint().status).toBe(0);
    writeFileSync(path.join(root, "f.ts"), 'export function f(s: string): number {\n  return eval("s.length") as number;\n}\n');
    const r = lint();
    expect(r.status).toBe(1);
    expect(r.stdout).toContain("eval `eval` at f.ts:2");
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
