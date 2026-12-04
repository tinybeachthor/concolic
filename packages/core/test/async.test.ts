import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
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
