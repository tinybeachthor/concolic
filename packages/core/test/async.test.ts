import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import nodeUtil from "node:util";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { Session, type SessionOptions } from "../src/index.ts";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const ex = (f: string) => path.join(root, "examples", f);
const tmp = () => mkdtempSync(path.join(tmpdir(), "concolic-"));

async function explore(exportName: string, options: Partial<SessionOptions> = {}, file = "async.ts") {
  const s = await Session.create({ file: ex(file), exportName, ledgerDir: tmp(), mutate: false, verifyResumes: 1, ...options });
  const rep = await s.explore({ maxRuns: 200, timeMs: 30_000 });
  return { s, rep };
}

const planted = <T extends { message?: string }>(fs: T[]): T | undefined => fs.find((f) => f.message?.startsWith("planted"));

describe("unhandled rejections", () => {
  it("fails a run whose un-awaited promise rejects, as Node does", async () => {
    const { s, rep } = await explore("fireAndForget");
    try {
      const bug = planted(rep.newFindings)!;
      expect(bug).toBeDefined();
      expect(bug.unhandled).toBe(true);
      expect(bug.kind).toBe("throw");
      expect(bug.args[0] as number).toBeLessThan(-5);
      expect(bug.v8).toMatchObject({ verdict: "confirmed", message: "planted: save failed" });
      expect(s.resumeStats.mismatches).toBe(0);
    } finally {
      await s.close();
    }
  });

  it("lets a rejection be handled before the microtasks run out", async () => {
    const { s, rep } = await explore("lateHandled");
    try {
      expect(rep.newFindings).toEqual([]);
    } finally {
      await s.close();
    }
  });

  it("does not take a rejection handled by a later timer for handled", async () => {
    const { s, rep } = await explore("handledTooLate");
    try {
      const bug = planted(rep.newFindings)!;
      expect(bug.unhandled).toBe(true);
      expect(bug.v8?.verdict).toBe("confirmed");
    } finally {
      await s.close();
    }
  });

  it("writes a test that fails on it", async () => {
    const { s, rep } = await explore("fireAndForget");
    try {
      const bug = planted(rep.newFindings)!;
      const out = path.join(tmp(), "fireAndForget.test.ts");
      const { code } = await s.exportTest(bug.id, out);
      expect(code).toContain('process.on("unhandledRejection"');
    } finally {
      await s.close();
    }
  });
});

describe("what a target leaves behind", () => {
  it("does not wait for an interval after the target returned", async () => {
    const { s, rep } = await explore("pollOnce");
    try {
      expect(rep.newFindings.map((f) => f.kind)).toEqual(["throw"]);
      expect(planted(rep.newFindings)?.args).toEqual([7]);
      expect(planted(rep.newFindings)?.v8?.verdict).toBe("confirmed");
    } finally {
      await s.close();
    }
  });

  it("runs a timer left behind, and fails the run when it throws", async () => {
    const { s, rep } = await explore("lateThrow");
    try {
      const bug = planted(rep.newFindings)!;
      expect(bug.args[0] as number).toBeGreaterThan(100);
      expect(bug.unhandled).toBeFalsy();
      expect(bug.v8?.verdict).toBe("confirmed");
    } finally {
      await s.close();
    }
  });
});

describe("mocks that fail", () => {
  const quota = ex("async/quota.ts");

  it("reaches code that only runs when a dependency fails", async () => {
    const s = await Session.create({ file: ex("async.ts"), exportName: "withRetry", ledgerDir: tmp(), mutate: false, verifyResumes: 1 });
    try {
      await s.mock(quota, "loadQuota", { fails: true });
      const rep = await s.explore({ maxRuns: 200, timeMs: 30_000 });
      const bug = planted(rep.newFindings)!;
      expect(bug).toBeDefined();
      expect((bug.args[0] as string).length).toBeGreaterThan(3);
      expect(bug.input.mocks["loadQuota$fails"]).toEqual([true, true, true]);
      expect(bug.v8?.verdict).toBe("confirmed");
      expect(s.resumeStats.mismatches).toBe(0);
    } finally {
      await s.close();
    }
  });

  it("does not report a failure the target lets through", async () => {
    const s = await Session.create({ file: ex("async.ts"), exportName: "passThrough", ledgerDir: tmp(), mutate: false });
    try {
      await s.mock(quota, "loadQuota", { fails: true });
      const rep = await s.explore({ maxRuns: 100, timeMs: 20_000 });
      expect(rep.newFindings).toEqual([]);
      const f = s.findings().find((x) => x.name === "MockFailure")!;
      expect(f).toMatchObject({ triage: "expected", message: "concolic: loadQuota() failed" });
    } finally {
      await s.close();
    }
  });

  it("makes a synchronous mock throw", async () => {
    const s = await Session.create({ file: ex("async.ts"), exportName: "withFallback", ledgerDir: tmp(), mutate: false });
    try {
      await s.mock(quota, "readFlag", { fails: true });
      const rep = await s.explore({ maxRuns: 100, timeMs: 20_000 });
      const bug = planted(rep.newFindings)!;
      expect((bug.args[0] as string).startsWith("beta")).toBe(true);
      expect(bug.v8?.verdict).toBe("confirmed");
    } finally {
      await s.close();
    }
  });

  it("reports a failure nobody handles", async () => {
    const s = await Session.create({ file: ex("async.ts"), exportName: "warmUp", ledgerDir: tmp(), mutate: false });
    try {
      await s.mock(quota, "loadQuota", { fails: true });
      const rep = await s.explore({ maxRuns: 100, timeMs: 20_000 });
      const bug = rep.newFindings.find((f) => f.name === "MockFailure")!;
      expect(bug).toMatchObject({ unhandled: true, kind: "throw" });
      expect(bug.v8?.verdict).toBe("confirmed");
    } finally {
      await s.close();
    }
  });

  it("goes away with unmock, and the inputs with it", async () => {
    const s = await Session.create({ file: ex("async.ts"), exportName: "withRetry", ledgerDir: tmp(), mutate: false });
    try {
      await s.mock(quota, "loadQuota", { fails: true });
      expect(s.schema.mocks!.some((m) => m.exportName === "loadQuota$fails")).toBe(true);
      await s.unmock("loadQuota");
      expect(s.schema.mocks!.some((m) => m.exportName.startsWith("loadQuota"))).toBe(false);
    } finally {
      await s.close();
    }
  });
});

describe("completion order", () => {
  const quota = ex("async/quota.ts");
  const open = (exportName: string, options: Partial<SessionOptions> = {}) =>
    Session.create({ file: ex("async.ts"), exportName, ledgerDir: tmp(), mutate: false, verifyResumes: 1, ...options });

  it("finds the order in which the last answer is a stale one", async () => {
    const s = await open("lastWriterWins");
    try {
      await s.mock(quota, "loadProfile");
      const rep = await s.explore({ maxRuns: 200, timeMs: 30_000 });
      const bug = planted(rep.newFindings)!;
      expect(bug).toBeDefined();
      // the first call answered last, so choice 0 is not the first call
      expect(bug.input.mocks["$order"]?.[0]).not.toBe(0);
      expect(bug.v8?.verdict).toBe("confirmed");
      expect(s.resumeStats.mismatches).toBe(0);
    } finally {
      await s.close();
    }
  });

  it("lets a timer win against a mocked call", async () => {
    const s = await open("withTimeout");
    try {
      await s.mock(quota, "loadProfile");
      const rep = await s.explore({ maxRuns: 100, timeMs: 20_000 });
      const bug = planted(rep.newFindings)!;
      expect(bug).toBeDefined();
      expect(bug.v8?.verdict).toBe("confirmed");
    } finally {
      await s.close();
    }
  });

  it("does not find it when each call settles at once", async () => {
    const s = await open("withTimeout", { interleave: false });
    try {
      await s.mock(quota, "loadProfile");
      const rep = await s.explore({ maxRuns: 100, timeMs: 20_000 });
      expect(planted(rep.newFindings)).toBeUndefined();
    } finally {
      await s.close();
    }
  });

  it("finds one order of three", async () => {
    const s = await open("threeSteps");
    try {
      await s.mock(quota, "loadStep");
      const rep = await s.explore({ maxRuns: 200, timeMs: 30_000 });
      const bug = planted(rep.newFindings)!;
      expect(bug).toBeDefined();
      expect(bug.v8?.verdict).toBe("confirmed");
    } finally {
      await s.close();
    }
  });
});

describe("exported tests", () => {
  it("replay unhandled rejections, failing mocks and completion orders", async () => {
    const dir = tmp();
    const cases: [string, ((s: Session) => Promise<void>) | undefined, Partial<SessionOptions>?][] = [
      ["fireAndForget", undefined],
      ["withRetry", (s) => s.mock(ex("async/quota.ts"), "loadQuota", { fails: true })],
      ["lastWriterWins", (s) => s.mock(ex("async/quota.ts"), "loadProfile")],
      ["withTimeout", (s) => s.mock(ex("async/quota.ts"), "loadProfile")],
      ["threeSteps", (s) => s.mock(ex("async/quota.ts"), "loadStep")],
      ["sumLater", undefined],
      ["drainStream", undefined],
      ["withHook", undefined],
      ["keepSome", undefined],
      ["viaStore", undefined],
      ["notifyAll", undefined, { asyncFailures: true }],
      ["readInput", undefined, { asyncFailures: true }],
    ];
    for (const [exp, setup, options] of cases) {
      const s = await Session.create({ file: ex("async.ts"), exportName: exp, ledgerDir: tmp(), mutate: false, ...options });
      try {
        await setup?.(s);
        const rep = await s.explore({ maxRuns: 200, timeMs: 30_000 });
        await s.exportTest(planted(rep.newFindings)!.id, path.join(dir, `${exp}.test.ts`));
      } finally {
        await s.close();
      }
    }
    const vitest = path.join(root, "node_modules/vitest/vitest.mjs");
    const env = { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0" };
    const r = spawnSync(process.execPath, [vitest, "run", "--root", dir], { cwd: root, encoding: "utf8", env });
    const out = nodeUtil.stripVTControlCharacters(r.stdout + r.stderr);
    for (const message of [
      "planted: save failed",
      "planted: gave up on a long id",
      "planted: stale admin response shown",
      "planted: timed out",
      "planted: step 3 came first, then 1",
      "planted: seven first",
      "planted: stop after data",
      "planted: hook said yes",
      "planted: kept two",
      "planted: corrupt value",
      "planted: failed after a partial send",
      "planted: input promise rejected",
    ]) {
      expect(out).toContain(message);
    }
    expect(out).toMatch(/Tests\s+12 failed/);
  }, 120_000);
});

describe("generators and cancellation", () => {
  it("runs the body of a generator target", async () => {
    const { s, rep } = await explore("countUp");
    try {
      const bug = planted(rep.newFindings)!;
      expect(bug.args).toEqual([4]);
      expect(bug.v8?.verdict).toBe("confirmed");
      const ok = s.runs.find((r) => r.status === "return" && (r.args[0] as number) === 3);
      expect(ok?.value).toEqual([0, 1, 2]);
    } finally {
      await s.close();
    }
  });

  it("draws from an async generator too", async () => {
    const { s, rep } = await explore("greet");
    try {
      const bug = planted(rep.newFindings)!;
      expect((bug.args[0] as string).startsWith("boom")).toBe(true);
      expect(bug.v8?.verdict).toBe("confirmed");
      expect(s.runs.some((r) => r.status === "return" && Array.isArray(r.value) && r.value.length === 2)).toBe(true);
    } finally {
      await s.close();
    }
  });

  it("has AbortController, and the V8 replay agrees", async () => {
    const { s, rep } = await explore("cancellable");
    try {
      const bug = planted(rep.newFindings)!;
      expect(bug.args[0] as number).toBeGreaterThan(9);
      expect(bug.v8?.verdict).toBe("confirmed");
    } finally {
      await s.close();
    }
  });

  it("times a signal out on virtual time", async () => {
    const { s, rep } = await explore("raceDeadline");
    try {
      const bug = planted(rep.newFindings)!;
      expect(bug.args[0] as number).toBeGreaterThan(50);
      expect(bug.v8?.verdict).toBe("confirmed");
    } finally {
      await s.close();
    }
  });
});

describe("async inputs", () => {
  it("takes a Promise parameter", async () => {
    const { s, rep } = await explore("sumLater");
    try {
      const bug = planted(rep.newFindings)!;
      expect((bug.args[0] as number[])[0]).toBe(7);
      expect(bug.v8?.verdict).toBe("confirmed");
      expect(s.schema.params[0]!.node.wrap).toBe("promise");
    } finally {
      await s.close();
    }
  });

  it("takes an async iterable parameter", async () => {
    const { s, rep } = await explore("drainStream");
    try {
      const bug = planted(rep.newFindings)!;
      expect((bug.args[0] as string[]).includes("stop")).toBe(true);
      expect(bug.v8?.verdict).toBe("confirmed");
    } finally {
      await s.close();
    }
  });

  it("takes a Promise property", async () => {
    const { s, rep } = await explore("useConfig");
    try {
      const bug = planted(rep.newFindings)!;
      expect(bug.v8?.verdict).toBe("confirmed");
    } finally {
      await s.close();
    }
  });

  it("takes async and sync callbacks", async () => {
    for (const exp of ["withHook", "keepSome"]) {
      const { s, rep } = await explore(exp);
      try {
        const bug = planted(rep.newFindings)!;
        expect(bug, exp).toBeDefined();
        expect(bug.v8?.verdict).toBe("confirmed");
      } finally {
        await s.close();
      }
    }
  });

  it("takes the methods of a parameter object", async () => {
    const { s, rep } = await explore("viaStore");
    try {
      const bug = planted(rep.newFindings)!;
      expect(bug.v8?.verdict).toBe("confirmed");
    } finally {
      await s.close();
    }
  });

  it("fails callbacks and rejects promise parameters only when asked to", async () => {
    for (const exp of ["notifyAll", "readInput"]) {
      const off = await explore(exp);
      const on = await explore(exp, { asyncFailures: true });
      try {
        expect(planted(off.rep.newFindings), `${exp} without`).toBeUndefined();
        const bug = planted(on.rep.newFindings)!;
        expect(bug, exp).toBeDefined();
        expect(bug.v8?.verdict).toBe("confirmed");
      } finally {
        await off.s.close();
        await on.s.close();
      }
    }
  });
});
