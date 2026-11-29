import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { createRequire } from "node:module";
import nodePath from "node:path";
import { tmpdir } from "node:os";
import nodeUtil from "node:util";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { Session } from "../src/index.ts";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const ex = (f: string) => nodePath.join(root, "examples", f);
const tmp = () => mkdtempSync(nodePath.join(tmpdir(), "concolic-"));
const shim = createRequire(import.meta.url);

async function explore(file: string, exportName: string, options: { mutate?: boolean } = {}) {
  const s = await Session.create({ file: ex(file), exportName, ledgerDir: tmp(), ...options });
  const rep = await s.explore({ maxRuns: 300, timeMs: 30_000 });
  return { s, rep };
}

const planted = <T extends { message?: string }>(fs: T[]): T | undefined => fs.find((f) => f.message?.startsWith("planted"));

describe("Node shims and symbolic sources", () => {
  it("treats file contents as inputs", async () => {
    const { s, rep } = await explore("node/config.ts", "loadPort");
    try {
      const bug = planted(rep.newFindings)!;
      expect(bug.message).toBe("planted: port out of range");
      const text = bug.input.mocks.fs_read![0] as string;
      expect(text.startsWith("port=")).toBe(true);
      expect(parseInt(text.slice(5), 10)).toBeGreaterThan(65535);
      expect(bug.v8?.verdict).toBe("confirmed");
      expect(s.explain(bug.firstRun).steps.map((x) => x.condition).join("\n")).toMatch(/fs\.readFile\(\)#0\.startsWith\("port="\)/);
      // a missing file is ENOENT, as in Node
      expect(rep.newFindings.some((f) => f.message?.startsWith("ENOENT: no such file or directory, open"))).toBe(true);
    } finally {
      await s.close();
    }
  });

  it("treats process.env keys as inputs", async () => {
    const { s, rep } = await explore("node/env.ts", "logLevel");
    try {
      const bug = planted(rep.newFindings)!;
      expect(bug.envKeys).toEqual(["LOG_LEVEL", "NODE_ENV"]);
      expect(bug.input.mocks.env).toEqual(["trace", "production"]);
      expect(bug.v8?.verdict).toBe("confirmed");
      expect(s.explain(bug.firstRun).steps.at(-1)!.condition).toBe('process.env.NODE_ENV === "production"');
    } finally {
      await s.close();
    }
  });

  it("solves for whether a process.env key is set, as `in` tests it", async () => {
    // mutation off: only the solver can reach the throw
    const { s, rep } = await explore("node/flags.ts", "colorLevel", { mutate: false });
    try {
      const bug = planted(rep.newFindings)!;
      expect(bug.envKeys).toEqual(["FORCE_COLOR", "CI"]);
      expect(bug.input.mocks.env).toEqual(["3", expect.any(String)]);
      expect(bug.v8?.verdict).toBe("confirmed");
      expect(s.explain(bug.firstRun).steps.map((x) => x.condition)).toEqual([
        "(process.env.FORCE_COLOR !== undefined)",
        'process.env.FORCE_COLOR === "3"',
        "(process.env.CI !== undefined)",
      ]);
      expect(rep.coverage).toMatchObject({ sidesCovered: 6, sidesTotal: 6 });
    } finally {
      await s.close();
    }
  });

  it("follows what a Proxy `has` trap answers, boolean or not", async () => {
    const { s, rep } = await explore("node/flags.ts", "parity", { mutate: false });
    try {
      const bug = planted(rep.newFindings)!;
      const n = bug.args[0] as number;
      expect(n > 100 && n % 2 === 0).toBe(true);
      expect(bug.v8?.verdict).toBe("confirmed");
    } finally {
      await s.close();
    }
  });

  it("runs events, util and Buffer like Node", async () => {
    const { s, rep } = await explore("node/events.ts", "ticks");
    try {
      const bug = planted(rep.newFindings)!;
      expect(bug.args).toEqual([14]);
      expect(bug.message).toBe("planted: got 42 (6f6b)");
      expect(bug.v8).toMatchObject({ verdict: "confirmed", message: "planted: got 42 (6f6b)" });
    } finally {
      await s.close();
    }
  });

  it("uses virtual timers and turns process.exit into an error", async () => {
    const { s, rep } = await explore("node/timers.ts", "backoff");
    try {
      expect(planted(rep.newFindings)?.args).toEqual([4]);
      const exit = rep.newFindings.find((f) => f.name === "ProcessExit");
      expect(exit?.message).toBe("process.exit(2) called");
      for (const f of rep.newFindings) expect(f.v8?.verdict).toBe("confirmed");
    } finally {
      await s.close();
    }
  });
});

describe("V8 replay", () => {
  it("reports engine-only failures apart from bugs", async () => {
    const { s, rep } = await explore("node/digest.ts", "digest");
    try {
      expect(rep.newFindings).toEqual([]);
      expect(rep.engineDivergent).toHaveLength(1);
      expect(rep.engineDivergent[0]).toMatchObject({
        message: "concolic: node:crypto is not available in the engine (createHash)",
        v8: { verdict: "divergent", status: "return" },
      });
    } finally {
      await s.close();
    }
  });

  it("exports tests that reproduce file and env inputs", async () => {
    const dir = tmp();
    for (const [file, exp] of [["node/config.ts", "loadPort"], ["node/env.ts", "logLevel"]] as const) {
      const { s } = await explore(file, exp);
      try {
        await s.exportTest(planted(s.findings())!.id, nodePath.join(dir, `${exp}.test.ts`));
      } finally {
        await s.close();
      }
    }
    const vitest = nodePath.join(root, "node_modules/vitest/vitest.mjs");
    // no colors: the parent run may be in a terminal (FORCE_COLOR is inherited)
    const env = { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0" };
    const r = spawnSync(process.execPath, [vitest, "run", "--root", dir], { cwd: root, encoding: "utf8", env });
    const out = nodeUtil.stripVTControlCharacters(r.stdout + r.stderr);
    expect(out).toMatch(/RangeError: planted: port out of range/);
    expect(out).toMatch(/Error: planted: trace logging in production/);
    expect(out).toMatch(/Tests\s+2 failed/);
  });
});

describe("shims match Node", () => {
  const util = shim("../../frontend/shims/util.cjs");
  const path = shim("../../frontend/shims/path.cjs");
  const assert = shim("../../frontend/shims/assert.cjs");

  it("util.format", () => {
    const cases: unknown[][] = [
      ["%s=%d", "a", 42],
      ["%i items, %f%%", 3.7, 1.5],
      ["%j", { a: [1, "x"] }],
      ["plain", 1, "two", { three: 3 }, [4]],
      ["%s", { nested: { deep: true } }],
      ["%o", new Map([[1, "a"]])],
    ];
    for (const c of cases) expect(util.format(...c)).toBe(nodeUtil.format(...(c as [string])));
  });

  it("path", () => {
    for (const parts of [["/a/b", "../c", "./d.txt"], ["a", "", "b/"], ["/x//y/", "z"]]) {
      expect(path.join(...parts)).toBe(nodePath.posix.join(...parts));
      expect(path.normalize(parts.join("/"))).toBe(nodePath.posix.normalize(parts.join("/")));
    }
    expect(path.relative("/a/b/c", "/a/d")).toBe(nodePath.posix.relative("/a/b/c", "/a/d"));
    expect([path.dirname("/a/b.c"), path.basename("/a/b.c", ".c"), path.extname("x.tar.gz")]).toEqual(["/a", "b", ".gz"]);
  });

  it("assert.strictEqual messages", () => {
    const msg = (fn: () => void) => {
      try {
        fn();
      } catch (e) {
        return [(e as Error).name, (e as Error).message, (e as { code?: string }).code];
      }
    };
    expect(msg(() => assert.strictEqual(1, 2))).toEqual(["AssertionError", "Expected values to be strictly equal:\n\n1 !== 2\n", "ERR_ASSERTION"]);
    expect(msg(() => assert.ok(0, "custom"))).toEqual(["AssertionError", "custom", "ERR_ASSERTION"]);
  });
});
