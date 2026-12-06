// Mutated inputs: they stay inside the schema and what must not change, and
// exploration with them reaches code no branch condition leads to.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BUILTIN_MOCKS,
  bundleTarget,
  constants,
  defaultArgs,
  extractSchema,
  misfitArgs,
  regexTokens,
  type TargetSchema,
} from "../../frontend/src/index.ts";
import { mutate, seededRng, Session, ZygotePool, type MutateContext, type RunInput, type SessionOptions } from "../src/index.ts";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const tmp = () => mkdtempSync(nodePath.join(tmpdir(), "concolic-"));

/** a target written for one test */
function fixture(source: string): string {
  const file = nodePath.join(tmp(), "target.ts");
  writeFileSync(file, source);
  return file;
}

const open = (file: string, exportName: string, extra: Partial<SessionOptions> = {}) =>
  Session.create({ file, exportName, ledgerDir: tmp(), outDir: tmp(), replayOnV8: false, ...extra });

const SHAPES = `
export type Shape = { kind: "circle"; r: number } | { kind: "box"; w: number; h: number };
export interface In {
  name: string;
  id: \`ord_\${string}\`;
  mode: "a" | "b";
  flag: boolean | "lax";
  items: { qty: number; note?: string }[];
  shape: Shape;
  extra: number | null;
}
export function f(v: In, n: number): number { return n; }
`;

const KINDS = `
export type Shape = { kind: "circle"; size: number } | { kind: "box"; size: string };
export interface In {
  when: Date;
  tags: Set<string>;
  prices: Map<string, number>;
  pair: [number, string];
  many: [string, ...string[]];
  either: string | string[] | { id: number };
  maybe?: number | null;
  shape: Shape;
}
export function g(v: In, ...rest: number[]): number { return rest.length; }
`;

/** numbers stay integers in the solver's range; a Date's time is its own */
function expectIntegers(v: unknown): void {
  if (typeof v === "number") {
    expect(Number.isInteger(v) && Math.abs(v) <= 2 ** 31, String(v)).toBe(true);
  } else if (v !== null && typeof v === "object" && !("$date" in v)) Object.values(v).forEach(expectIntegers);
}

describe("mutate", () => {
  const schema = (): TargetSchema => extractSchema({ file: fixture(SHAPES), exportName: "f" }, { maxArrayLength: 3 });
  const start = (s: TargetSchema): RunInput => {
    const args = defaultArgs(s);
    (args[0] as { id: string }).id = "ord_1";
    return { args, mocks: {} };
  };
  const context = (s: TargetSchema, frozen: string[] = [], seed = 7): MutateContext => ({
    schema: s,
    near: { strings: ["abc"], numbers: [42] },
    all: { strings: ["abc", "="], numbers: [42, 1000] },
    others: [],
    frozen: new Set(frozen),
    rng: seededRng(seed),
  });
  const chain = (s: TargetSchema, ctx: MutateContext, n: number) => {
    const out: RunInput[] = [];
    let cur = start(s);
    for (let i = 0; i < n; i++) {
      cur = mutate(cur, ctx) ?? cur;
      out.push(cur);
    }
    return out;
  };

  it("stays inside the schema and reaches all of its shapes", () => {
    const s = schema();
    const mutants = chain(s, context(s), 3000);
    for (const m of mutants) {
      expect(misfitArgs(s, m.args), JSON.stringify(m.args)).toBeUndefined();
      expectIntegers(m.args);
    }
    type V = { name: string; id: string; items: { note?: unknown }[]; shape: { kind: string }; extra: unknown; flag: unknown };
    const vs = mutants.map((m) => m.args[0] as V);
    expect(vs.some((v) => v.name.includes("abc"))).toBe(true);
    expect(vs.some((v) => v.items.length === 3)).toBe(true);
    expect(vs.some((v) => v.items.some((x) => typeof x.note === "string"))).toBe(true);
    expect(new Set(vs.map((v) => v.shape.kind))).toEqual(new Set(["circle", "box"]));
    expect(new Set(vs.map((v) => v.flag))).toContain("lax");
    expect(vs.some((v) => typeof v.extra === "number")).toBe(true);
    expect(mutants.some((m) => m.args[1] === 42)).toBe(true);
    // a declared template holds for every input, so its string is left alone
    expect(new Set(vs.map((v) => v.id))).toEqual(new Set(["ord_1"]));
  });

  it("stays inside Dates, Maps, Sets, tuples, rest parameters and mixed unions", () => {
    const s = extractSchema({ file: fixture(KINDS), exportName: "g" }, { maxArrayLength: 3 });
    const input = { args: defaultArgs(s), mocks: {} };
    expect(misfitArgs(s, input.args)).toBeUndefined();
    const ctx = context(s);
    let cur: RunInput = input;
    const mutants: RunInput[] = [];
    for (let i = 0; i < 6000; i++) {
      cur = mutate(cur, ctx) ?? cur;
      mutants.push(cur);
      expect(misfitArgs(s, cur.args), JSON.stringify(cur.args)).toBeUndefined();
      expectIntegers(cur.args);
      // no entry is lost to a repeated key
      const v = cur.args[0] as { tags: { $set: string[] }; prices: { $map: [string, number][] } };
      expect(new Set(v.tags.$set).size).toBe(v.tags.$set.length);
      expect(new Set(v.prices.$map.map((e) => e[0])).size).toBe(v.prices.$map.length);
    }
    type V = {
      when: { $date: number | null };
      tags: { $set: string[] };
      prices: { $map: [string, number][] };
      pair: [number, string];
      many: string[];
      either: unknown;
      maybe: unknown;
      shape: { kind: string; size: unknown };
    };
    const vs = mutants.map((m) => m.args[0] as V);
    expect(vs.some((v) => v.when.$date === null)).toBe(true);
    expect(vs.some((v) => v.when.$date === 0)).toBe(true);
    expect(vs.some((v) => v.tags.$set.includes("abc"))).toBe(true);
    expect(vs.some((v) => v.prices.$map.some(([k, n]) => k === "abc" && n === 42))).toBe(true);
    expect(vs.some((v) => v.pair[0] === 42 && v.pair[1].includes("abc"))).toBe(true);
    expect(Math.max(...vs.map((v) => v.many.length))).toBe(3);
    expect(Math.min(...vs.map((v) => v.many.length))).toBe(1);
    expect(new Set(vs.map((v) => (Array.isArray(v.either) ? "array" : typeof v.either)))).toEqual(new Set(["string", "array", "object"]));
    expect(vs.some((v) => v.maybe === null)).toBe(true);
    expect(vs.some((v) => typeof v.maybe === "number")).toBe(true);
    expect(new Set(vs.map((v) => `${v.shape.kind} ${typeof v.shape.size}`))).toEqual(new Set(["circle number", "box string"]));
    expect(mutants.some((m) => m.args.length > 1 && (m.args[1] as number[]).includes(42))).toBe(true);
  });

  it("leaves a frozen Map key, Date and size alone", () => {
    const s = extractSchema({ file: fixture(KINDS), exportName: "g" }, { maxArrayLength: 3 });
    const args = defaultArgs(s);
    Object.assign(args[0] as object, { prices: { $map: [["keep", 1]] }, when: { $date: 5 } });
    const ctx = context(s, ["arg0.prices$key[0]", "arg0.when$time", "arg0.when$valid"]);
    let cur: RunInput = { args, mocks: {} };
    for (let i = 0; i < 2000; i++) {
      cur = mutate(cur, ctx)!;
      const v = cur.args[0] as { prices: { $map: [string, number][] }; when: { $date: number } };
      expect(v.prices.$map.map((e) => e[0])).toEqual(["keep"]);
      expect(v.when).toEqual({ $date: 5 });
    }
  });

  it("leaves frozen variables and the structure holding them alone", () => {
    const s = schema();
    const input = start(s);
    (input.args[0] as { items: unknown[] }).items = [{ qty: 5, note: "keep" }];
    const ctx = context(s, ["arg0.items[0].note", "arg1"]);
    let cur = input;
    for (let i = 0; i < 1000; i++) {
      cur = mutate(cur, ctx)!;
      expect(cur.args[1]).toBe(input.args[1]);
      expect((cur.args[0] as { items: { note: string }[] }).items.map((x) => x.note)).toEqual(["keep"]);
    }
  });

  it("gives the same inputs for the same seed", () => {
    const s = schema();
    expect(chain(s, context(s, [], 3), 200)).toEqual(chain(s, context(s, [], 3), 200));
    expect(chain(s, context(s, [], 3), 200)).not.toEqual(chain(s, context(s, [], 4), 200));
  });

  it("gives nothing when nothing may change", () => {
    const s = extractSchema({ file: fixture("export function g(n: number): number { return n; }"), exportName: "g" }, { maxArrayLength: 3 });
    expect(mutate({ args: [1], mocks: {} }, context(s, ["arg0"]))).toBeUndefined();
  });
});

describe("constants", () => {
  it("are the program's literals, not its module paths or types", () => {
    const file = fixture(`
import x from "node:path";
type T = "typed";
export const f = (s: string, n: number) => s === "tok" || n === 61 || /^Bearer [;=]\\.x{2}$/.test(s) || \`pre-\${n}\`;
`);
    const values = constants(file).map((c) => c.value);
    expect(values).toEqual(expect.arrayContaining(["tok", 61, "=", "Bearer ", ";", ".x", "pre-"]));
    expect(values).not.toContain("node:path");
    expect(values).not.toContain("typed");
    expect(values).not.toContain("2");
  });

  it("read regex literals as the text they match", () => {
    expect(regexTokens("^(?:GET|PUT) \\/v\\d+\\x41[a-c]?$")).toEqual(["GET", "PUT", " /v", "A", "a", "c"]);
  });
});

describe("untraced runs", () => {
  it("execute the same branch sides as traced ones, without a trace", async () => {
    const file = fixture(`
const TABLE: Record<string, number> = { a: 1 };
export function f(s: string, xs: number[]): number { const k = TABLE[s]; return k ? 1 : 0; }
`);
    const s = extractSchema({ file, exportName: "f" }, { maxArrayLength: 3 });
    s.mocks = [...BUILTIN_MOCKS];
    const { bundlePath } = await bundleTarget({ file, exportName: "f" }, { schema: s, outDir: tmp() });
    const pool = await ZygotePool.start(bundlePath, 1);
    try {
      const run = (args: unknown[], concrete = false) => pool.run({ args, mocks: {}, ...(concrete ? { concrete } : {}) } as RunInput);
      const traced = await run(["a", []]);
      const untraced = await run(["a", []], true);
      expect(untraced.sym!.vars).toEqual([]);
      expect(untraced.sym!.trace).toEqual([]);
      expect(untraced.sym!.cov!.length).toBeGreaterThan(0);
      expect(untraced.sym!.cov).toEqual(traced.sym!.cov);
      expect((await run(["b", []], true)).sym!.cov).not.toEqual(untraced.sym!.cov);
      // building the inputs is not the target's coverage
      expect((await run(["a", [1, 2, 3]], true)).sym!.cov).toEqual(untraced.sym!.cov);
    } finally {
      await pool.close();
    }
  });
});

describe("exploring with mutation", () => {
  afterEach(() => void vi.unstubAllEnvs());

  // normalize is not modeled (its answer is concrete): nothing past it is on the frontier. Each step
  // executes something new, which is what mutation builds on.
  const BEHIND_SPLIT = `
export function run(line: string): number {
  const parts = line.normalize().split(":");
  if (parts.length > 1) {
    if (parts[0] === "cmd") throw new Error("planted");
    return 1;
  }
  return 0;
}
`;

  const planted = async (extra: Partial<SessionOptions>) => {
    const s = await open(fixture(BEHIND_SPLIT), "run", extra);
    const report = await s.explore({ maxRuns: 500, timeMs: 40_000, stopWhen: "plateau", plateauRuns: 200 });
    return { s, report };
  };

  it("reaches code behind lost symbolic data, which solving does not", async () => {
    const off = await planted({ mutate: false });
    // on by default
    const on = await planted({ replayOnV8: true });
    try {
      expect(off.s.findings()).toEqual([]);
      expect(off.report.mutation).toBeUndefined();
      expect(on.s.findings().map((f) => [f.message, f.v8?.verdict])).toEqual([["planted", "confirmed"]]);
      expect(on.report.newFindings).toHaveLength(1);
    } finally {
      await off.s.close();
      await on.s.close();
    }
  });

  it("adds only the mutants that did something new, and repeats itself", async () => {
    const a = await planted({ mutate: true });
    const b = await planted({ mutate: true });
    try {
      const m = a.report.mutation!;
      expect(m.run).toBeGreaterThan(m.kept);
      // the seed run and the kept mutants; nothing was left to solve
      expect(a.s.runs.length).toBe(1 + m.kept);
      expect(a.s.runs.every((r) => r.newEdges > 0)).toBe(true);
      expect(b.s.runs.map((r) => r.args)).toEqual(a.s.runs.map((r) => r.args));
    } finally {
      await a.s.close();
      await b.s.close();
    }
  });

  it("runs mutated Maps and rest arguments, and takes test inputs as seeds", async () => {
    const file = fixture(`
export function run(m: Map<string, number>, ...rest: string[]): number {
  if (String([...m.keys(), ...rest]).split(":").length > 1) throw new Error("planted");
  return 0;
}
`);
    const s = await open(file, "run", { replayOnV8: true });
    try {
      await s.addSeeds([{ input: { args: [{ $map: [["a", 1]] }, "b"], mocks: {} }, kind: "test", source: "a test", call: true }]);
      await s.explore({ maxRuns: 200, timeMs: 40_000, stopWhen: "plateau", plateauRuns: 200 });
      expect(s.findings().map((f) => [f.message, f.v8?.verdict])).toEqual([["planted", "confirmed"]]);
      expect(s.mutationStats.kept).toBeGreaterThan(0);
    } finally {
      await s.close();
    }
  });

  it("explores as without it until solving stalls", async () => {
    // one solver, so that equal queries get equal models
    vi.stubEnv("CONCOLIC_SOLVERS", "z3");
    const file = nodePath.join(root, "examples/tokens-mini.ts");
    const explore = async (mutate: boolean, stopWhen: "plateau" | "budget", maxRuns: number) => {
      const s = await open(file, "evaluate", { mutate, resume: false });
      try {
        await s.explore({ maxRuns, timeMs: 50_000, stopWhen });
        return { inputs: s.runs.map((r) => r.args), mutants: s.mutationStats.run };
      } finally {
        await s.close();
      }
    };
    const off = await explore(false, "plateau", 1000);
    const on = await explore(true, "plateau", off.inputs.length + 40);
    expect(on.inputs.slice(0, off.inputs.length)).toEqual(off.inputs);
    expect(on.inputs.length).toBeGreaterThan(off.inputs.length);
    // so too without a plateau to stop at: nothing is mutated before the stall
    const early = await explore(true, "budget", 20);
    expect(early.mutants).toBe(0);
    expect(early.inputs).toEqual(off.inputs.slice(0, 20));
  });

  it("gives up soon where it finds nothing", async () => {
    const file = fixture("export function f(n: number): number { return n > 0 ? 1 : 0; }");
    const mutants = async (plateauRuns?: number) => {
      const s = await open(file, "f", { mutate: true });
      try {
        const report = await s.explore({ stopWhen: "plateau", plateauRuns });
        expect(report.stopped).toBe("exhausted");
        expect(report.mutation!.kept).toBe(0);
        return report.mutation!.run;
      } finally {
        await s.close();
      }
    };
    // in rounds of up to 32, until as many as `plateauRuns` found nothing
    const few = await mutants();
    expect(few).toBeGreaterThanOrEqual(50);
    expect(few).toBeLessThanOrEqual(64);
    const more = await mutants(200);
    expect(more).toBeGreaterThanOrEqual(200);
    expect(more).toBeLessThanOrEqual(232);
  });

  it("keeps to the run and time budgets", async () => {
    const s = await open(fixture(BEHIND_SPLIT), "run", { mutate: true });
    try {
      const report = await s.explore({ maxRuns: 2 });
      expect(s.runs.length).toBeLessThanOrEqual(2);
      expect(report.runs).toBe(s.runs.length);
    } finally {
      await s.close();
    }
  });

  it("only makes inputs that satisfy the assumptions", async () => {
    const file = fixture(`
export function f(n: number, s: string): number { return s.normalize().split(",").length > 1 && n > 0 ? 1 : 0; }
`);
    const s = await open(file, "f", { mutate: true });
    try {
      await s.explore({ maxRuns: 20, stopWhen: "plateau" });
      const { seed } = await s.assume("n === 7");
      await s.explore({ maxRuns: 100, stopWhen: "plateau" });
      expect(s.runs.slice(seed.id).every((r) => r.args[0] === 7)).toBe(true);
    } finally {
      await s.close();
    }
  });

  it("runs resumed solves alongside, consistently", async () => {
    const s = await open(nodePath.join(root, "examples/tokens-mini.ts"), "evaluate", { mutate: true, resume: true, verifyResumes: 1 });
    try {
      await s.explore({ maxRuns: 200, timeMs: 30_000 });
      expect(s.mutationStats.kept).toBeGreaterThan(0);
      expect(s.resumeMismatches).toEqual([]);
    } finally {
      await s.close();
    }
  });
});
