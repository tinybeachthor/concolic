// Two versions of a target on the same inputs: where their results differ,
// found by the solver too, and what is left uncompared.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { baseOf } from "../../frontend/src/index.ts";
import { compareVersions, copyBase, Session, type SessionOptions } from "../src/index.ts";

type Files = Record<string, string>;

/** a git project: `base` on main, `head` committed on a branch from it */
function repo(base: Files, head: Files): string {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "concolic-versions-")));
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: root,
      encoding: "utf8",
      env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" },
    });
  const write = (files: Files) => {
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
      writeFileSync(path.join(root, name), text);
    }
  };
  git("init", "-q", "-b", "main");
  write(base);
  git("add", ".");
  git("commit", "-q", "-m", "base");
  git("checkout", "-q", "-b", "feature");
  write(head);
  git("add", ".");
  git("commit", "-q", "-m", "change");
  return root;
}

const open = (root: string, file: string, exportName: string, extra: Partial<SessionOptions> = {}) =>
  Session.create({
    file: path.join(root, file),
    exportName,
    ledgerDir: path.join(root, ".concolic", "ledger"),
    outDir: path.join(root, ".concolic", "build"),
    replayOnV8: false,
    workers: 1,
    ...extra,
  });

/** the changed version, explored a little, then compared */
async function compare(root: string, file: string, exportName: string, o: { search?: boolean; timeMs?: number } = {}) {
  const head = await open(root, file, exportName);
  try {
    await head.explore({ maxRuns: 60, timeMs: 10_000, stopWhen: "plateau" });
    return await compareVersions(head, { base: "main", timeMs: o.timeMs ?? 20_000, search: o.search ?? true });
  } finally {
    await head.close();
  }
}

// the change deletes a branch the new version knows nothing about
const MAGIC_BASE = `export function price(code: string, n: number): number {
  if (code === "magic") return 100;
  if (n > 10) return n * 2;
  return n;
}
`;
const MAGIC_HEAD = `export function price(code: string, n: number): number {
  if (n > 10) return n * 2;
  return n;
}
`;

describe("comparing versions", () => {
  it("finds a difference only the solver reaches, and confirms it on Node", async () => {
    const root = repo({ "price.ts": MAGIC_BASE }, { "price.ts": MAGIC_HEAD });
    // the inputs of the new version's own exploration never say "magic"
    const known = await compare(root, "price.ts", "price", { search: false });
    expect(known.skipped).toBeUndefined();
    expect(known.differences).toEqual([]);
    expect(known.inputs.run).toBeGreaterThan(0);

    const found = await compare(root, "price.ts", "price");
    expect(found.differences.map((f) => f.args[0])).toEqual(["magic"]);
    const [d] = found.differences;
    expect(d!.v8?.verdict).toBe("confirmed");
    expect(d!.v8?.change).toEqual({ head: expect.any(String), base: "100" });
    expect(found.unconfirmed).toBe(0);
    // a deletion marks the line before it
    expect(found.focus).toEqual(["price.ts:1-1"]);
  });

  it("reports nothing when only the code changed", async () => {
    const root = repo(
      { "f.ts": `export function f(n: number): number {\n  if (n > 10) return n * 2;\n  return n;\n}\n` },
      { "f.ts": `export function f(n: number): number {\n  return n > 10 ? n * 2 : n;\n}\n` },
    );
    const r = await compare(root, "f.ts", "f");
    expect(r.skipped).toBeUndefined();
    expect(r.differences).toEqual([]);
    expect(r.unconfirmed).toBe(0);
    expect(r.notCompared).toBe(0);
  });

  it("names where object results differ, async ones included", async () => {
    const root = repo(
      { "f.ts": `export async function f(n: number): Promise<{ total: number; tag: string }> {\n  return { total: n * 2, tag: "x" };\n}\n` },
      { "f.ts": `export async function f(n: number): Promise<{ total: number; tag: string }> {\n  return { total: n * 2 + (n > 5 ? 1 : 0), tag: "x" };\n}\n` },
    );
    const r = await compare(root, "f.ts", "f");
    expect(r.differences.length).toBe(1);
    expect(r.differences[0]!.v8?.message).toBe("result.total");
    expect(r.differences[0]!.args[0]).toBeGreaterThan(5);
  });

  it("sees a change made only in a file the target imports", async () => {
    const root = repo(
      { "f.ts": `import { rate } from "./rate.ts";\nexport function f(n: number): number {\n  return n * rate;\n}\n`, "rate.ts": `export const rate = 2;\n` },
      { "rate.ts": `export const rate = 3;\n` },
    );
    const r = await compare(root, "f.ts", "f");
    expect(r.focus).toEqual(["rate.ts:1-1"]);
    expect(r.differences.length).toBe(1);
    expect(r.differences[0]!.v8?.change).toEqual({ head: expect.any(String), base: expect.any(String) });
  });

  it("gives both versions the same value from a mocked dependency", async () => {
    const files = {
      "db.ts": `export function lookup(id: string): number {\n  return id.length;\n}\n`,
      "f.ts": `import { lookup } from "./db.ts";\nexport function f(id: string): number {\n  const v = lookup(id);\n  return v + 1;\n}\n`,
    };
    // the same result, written another way: other values from the mock would show as differences
    const root = repo(files, { "f.ts": `import { lookup } from "./db.ts";\nexport function f(id: string): number {\n  const v = lookup(id);\n  return 1 + v;\n}\n` });
    const head = await open(root, "f.ts", "f");
    try {
      await head.mock(path.join(root, "db.ts"), "lookup");
      await head.explore({ maxRuns: 30, timeMs: 10_000, stopWhen: "plateau" });
      const r = await compareVersions(head, { base: "main", search: true, timeMs: 15_000 });
      expect(r.skipped).toBeUndefined();
      expect(r.differences).toEqual([]);
      expect(r.inputs.run).toBeGreaterThan(0);
    } finally {
      await head.close();
    }
    // and a real difference through the mock shows
    const changed = repo(files, { "f.ts": `import { lookup } from "./db.ts";\nexport function f(id: string): number {\n  return lookup(id) + 2;\n}\n` });
    const head2 = await open(changed, "f.ts", "f");
    try {
      await head2.mock(path.join(changed, "db.ts"), "lookup");
      await head2.explore({ maxRuns: 30, timeMs: 10_000, stopWhen: "plateau" });
      const r = await compareVersions(head2, { base: "main", timeMs: 15_000 });
      expect(r.differences.length).toBe(1);
    } finally {
      await head2.close();
    }
  });

  it("does not compare what depends on the environment", async () => {
    const source = (k: string) => `export function f(): number {\n  return process.env.MODE === "a" ? ${k} : 0;\n}\n`;
    const root = repo({ "f.ts": source("1") }, { "f.ts": source("2") });
    const r = await compare(root, "f.ts", "f");
    expect(r.differences).toEqual([]);
    expect(r.reads).toBeGreaterThan(0);
  });

  it("does not blame a version for a run that timed out", async () => {
    const root = repo(
      { "f.ts": `export function f(n: number): number {\n  return n;\n}\n` },
      { "f.ts": `export function f(n: number): number {\n  if (n === 5) for (;;) {}\n  return n;\n}\n` },
    );
    const head = await open(root, "f.ts", "f", { runTimeoutMs: 300 });
    try {
      await head.explore({ maxRuns: 30, timeMs: 10_000, stopWhen: "plateau" });
      const r = await compareVersions(head, { base: "main", search: true, timeMs: 15_000 });
      expect(r.differences).toEqual([]);
      expect(r.notCompared).toBeGreaterThan(0);
    } finally {
      await head.close();
    }
  });

  it("leaves the open session as it was", async () => {
    const root = repo({ "price.ts": MAGIC_BASE }, { "price.ts": MAGIC_HEAD });
    const head = await open(root, "price.ts", "price");
    try {
      await head.explore({ maxRuns: 30, timeMs: 10_000, stopWhen: "plateau" });
      const [runs, findings, items] = [head.runs.length, head.findings().length, head.items.length];
      const r = await compareVersions(head, { base: "main", search: true, timeMs: 15_000 });
      expect(r.differences.length).toBe(1);
      expect([head.runs.length, head.findings().length, head.items.length]).toEqual([runs, findings, items]);
      // the difference is not in its ledger either: triaging it would hide the next one
      expect(head.findings().some((f) => f.name === "BehaviorChange")).toBe(false);
    } finally {
      await head.close();
    }
  });

  describe("what it cannot compare", () => {
    it("says when a parameter has another type", async () => {
      const root = repo(
        { "f.ts": `export function f(n: number): number {\n  return n;\n}\n` },
        { "f.ts": `export function f(n: string): number {\n  return n.length;\n}\n` },
      );
      const r = await compare(root, "f.ts", "f");
      expect(r.skipped).toMatch(/parameter n has another type/);
      expect(r.differences).toEqual([]);
    });

    it("says when the base has no such function", async () => {
      const root = repo(
        { "f.ts": `export function g(n: number): number {\n  return n;\n}\n` },
        { "f.ts": `export function g(n: number): number {\n  return n;\n}\nexport function f(n: number): number {\n  return n + 1;\n}\n` },
      );
      const r = await compare(root, "f.ts", "f");
      expect(r.skipped).toMatch(/no such function/);
    });

    it("says when the file is new", async () => {
      const root = repo({ "other.ts": `export const x = 1;\n` }, { "f.ts": `export function f(n: number): number {\n  return n;\n}\n` });
      const r = await compare(root, "f.ts", "f");
      expect(r.skipped).toMatch(/does not exist at/);
    });

    it("says when nothing the target is built from changed", async () => {
      const f = `export function f(n: number): number {\n  return n;\n}\n`;
      const root = repo({ "f.ts": f, "note.md": "a\n" }, { "note.md": "b\n" });
      const r = await compare(root, "f.ts", "f");
      expect(r.skipped).toMatch(/nothing the target is built from has changed/);
    });

    it("takes a new optional parameter, and refuses a new required one", async () => {
      const root = repo(
        { "f.ts": `export function f(n: number): number {\n  return n;\n}\n` },
        { "f.ts": `export function f(n: number, extra?: number): number {\n  return extra === undefined ? n : n + extra;\n}\n` },
      );
      const r = await compare(root, "f.ts", "f");
      expect(r.skipped).toBeUndefined();
      // given a value for the new parameter, the version that has it differs
      expect(r.differences.length).toBe(1);
      const required = repo(
        { "f.ts": `export function f(n: number): number {\n  return n;\n}\n` },
        { "f.ts": `export function f(n: number, extra: number): number {\n  return n + extra;\n}\n` },
      );
      expect((await compare(required, "f.ts", "f")).skipped).toMatch(/new and required/);
    });
  });
});

describe("a session against another version", () => {
  it("has one variable per input, whichever version reads it", async () => {
    const root = repo(
      { "f.ts": `export function f(a: { n: number; s: string; xs: number[] }): number {\n  return a.n > 3 && a.s === "x" ? a.xs.length : 0;\n}\n` },
      { "f.ts": `export function f(a: { n: number; s: string; xs: number[] }): number {\n  return a.xs.length > 0 && a.s === "x" && a.n > 3 ? a.xs.length : 0;\n}\n` },
    );
    const copy = copyBase("main", { cwd: root });
    const file = path.join(root, "f.ts");
    const s = await open(root, "f.ts", "f", { against: { baseFile: baseOf(copy, file), headRoot: copy.headRoot, baseRoot: copy.baseRoot } });
    try {
      const run = await s.runInput({ args: [{ n: 5, s: "x", xs: [1, 2] }], mocks: {} });
      expect(run.status).toBe("return");
      const names = run.sym!.vars.map((v) => v.name);
      expect(new Set(names).size).toBe(names.length);
      expect(names).toEqual(expect.arrayContaining(["arg0.n", "arg0.s", "arg0.xs.length"]));
      // both versions branched on them
      expect(run.decisions.length).toBeGreaterThan(3);
    } finally {
      await s.close();
    }
  });

  it("copies a revision once and keeps it", async () => {
    const root = repo({ "f.ts": "export const a = 1;\n" }, { "f.ts": "export const a = 2;\n" });
    const a = copyBase("main", { cwd: root });
    const b = copyBase("main", { cwd: root });
    expect(b.baseRoot).toBe(a.baseRoot);
    expect(a.baseRoot.startsWith(path.join(root, ".concolic", "base"))).toBe(true);
    expect(() => copyBase("--output=x", { cwd: root })).toThrow(/not a revision/);
  });
});
