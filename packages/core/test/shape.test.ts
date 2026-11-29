// The shape of a run (its branches on concrete values) guides the search into
// code behind a tokenizer.
import { mkdtempSync } from "node:fs";
import nodePath from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Session, type SessionOptions } from "../src/index.ts";

const root = fileURLToPath(new URL("../../../", import.meta.url));

const open = (file: string, exportName: string, extra: Partial<SessionOptions> = {}) =>
  Session.create({
    file: nodePath.join(root, "examples", file),
    exportName,
    ledgerDir: mkdtempSync(nodePath.join(tmpdir(), "concolic-")),
    replayOnV8: false,
    ...extra,
  });

afterEach(() => void vi.unstubAllEnvs());

describe("run shapes", () => {
  it("tell apart what the parser does, not which characters were read", async () => {
    const s = await open("tokens.ts", "parseList");
    try {
      const shape = async (src: string) => (await s.runInput([src])).sym!.shape!;
      const one = await shape("(1");
      expect(await shape("(2")).toBe(one);
      expect(await shape("((")).not.toBe(one);
      expect(await shape("(1")).toBe(one);
    } finally {
      await s.close();
    }
  });

  it("agree between resumed runs and runs from the start", async () => {
    const s = await open("tokens.ts", "parseList", { resume: true, verifyResumes: 1 });
    try {
      await s.explore({ maxRuns: 200 });
      expect(s.resumeStats.verified).toBeGreaterThan(0);
      expect(s.resumeMismatches).toEqual([]);
    } finally {
      await s.close();
    }
  });
});

// mutation off: it is another way past a parser, and these are about the order
describe("shape guidance", () => {
  const planted = async (shapeGuidance: boolean) => {
    const s = await open("tokens.ts", "parseList", { shapeGuidance, resume: false, mutate: false });
    try {
      await s.explore({ maxRuns: 1500, timeMs: 50_000 });
      return s.findings().some((f) => f.message === "planted: a nested pair");
    } finally {
      await s.close();
    }
  };

  it("reaches a bug behind token kinds", async () => {
    expect(await planted(true)).toBe(true);
  });

  it("is what reaches it: breadth first alone does not", async () => {
    expect(await planted(false)).toBe(false);
  });

  it("changes nothing where runs only differ in branches on the input", async () => {
    // one solver, so that equal queries get equal models
    vi.stubEnv("CONCOLIC_SOLVERS", "z3");
    const inputs = async (shapeGuidance: boolean) => {
      const s = await open("text.ts", "parseFlag", { shapeGuidance, resume: false, mutate: false });
      try {
        await s.explore({ maxRuns: 150, timeMs: 50_000 });
        expect(new Set(s.runs.map((r) => r.sym?.shape)).size).toBe(1);
        return s.runs.map((r) => r.args);
      } finally {
        await s.close();
      }
    };
    expect(await inputs(true)).toEqual(await inputs(false));
  });
});
