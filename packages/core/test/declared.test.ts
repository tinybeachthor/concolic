// Refinements declared in types: read from the signature, respected by every
// input, and ignored on request.
import { mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { extractSchema, predicateSubject } from "../../frontend/src/index.ts";
import { compileAssumption, declaredFor, Session, type RunInput } from "../src/index.ts";

const root = fileURLToPath(new URL("../../..", import.meta.url));
const target = { file: path.join(root, "examples/refined.ts"), exportName: "price" };
const temp = () => mkdtempSync(path.join(os.tmpdir(), "concolic-declared-"));

const valid = (i: RunInput) => {
  const [percent, count, code, id, sku] = i.args as [number, number, string, string, string];
  return (
    percent >= 0 && percent <= 100 && count % 2 === 0 && /^[a-z]+$/.test(code) &&
    id.startsWith("ord_") && /^sku-(?:-?(?:0|[1-9][0-9]*)(?:\.[0-9]*[1-9])?)$/.test(sku)
  );
};

describe("declared refinements", () => {
  it("are read from brands and template literal types", () => {
    const [percent, count, code, id, sku] = extractSchema(target).params.map((p) => p.node);
    expect(percent).toEqual({ kind: "number", refine: [{ subject: "n", expr: "n >= 0 && n <= 100" }] });
    expect(count).toEqual({ kind: "number", refine: [{ subject: "n", expr: "n % 2 === 0" }] });
    expect(code).toEqual({ kind: "string", refine: [{ subject: "a", expr: "/^[a-z]+$/.test(a)" }] });
    expect(id).toEqual({ kind: "string", refine: [{ subject: "s", expr: 's.startsWith("ord_")' }] });
    expect(sku).toMatchObject({ kind: "string", pattern: expect.stringContaining("^sku-") });
    expect(predicateSubject("Number.isInteger(value) && value > 0")).toBe("value");
    expect(predicateSubject("a < b")).toBeUndefined();
  });

  it("keeps the base type of other brands, unions and nesting", () => {
    const dir = temp();
    const file = path.join(dir, "brands.ts");
    writeFileSync(
      file,
      `declare const brand: unique symbol;
       declare const refinementBrand: unique symbol;
       type Refined<B, P extends string> = B & { readonly [refinementBrand]: { readonly [K in P]: true } };
       type Id = string & { readonly [brand]: "id" };
       type Flag = boolean & { readonly [brand]: "flag" };
       type Mode = ("a" | "b") & { readonly [brand]: "mode" };
       type Positive = Refined<number, "n > 0">;
       type Small = Refined<Positive, "value < 10">;
       type Loose = "x" | (string & {});
       type Path = \`/\${string}\` | "root";
       type Odd = Refined<string, "s === s.toLowerCase()">;
       export function f(id: Id, flag: Flag, mode: Mode, n: Small, loose: Loose, p: Path, odd: Odd, m?: Positive) {}`,
    );
    const nodes = extractSchema({ file, exportName: "f" }).params.map((p) => p.node);
    expect(nodes[0]).toEqual({ kind: "string" });
    expect(nodes[1]).toEqual({ kind: "boolean" });
    expect(nodes[2]).toEqual({ kind: "string", literals: ["a", "b"] });
    expect((nodes[3] as { refine: unknown[] }).refine).toHaveLength(2);
    expect(nodes[4]).toEqual({ kind: "string" });
    expect(nodes[5]).toMatchObject({ kind: "string", pattern: expect.stringContaining("root") });
    expect(nodes[7]).toMatchObject({ kind: "optional", inner: { kind: "number", refine: [{ expr: "n > 0" }] } });
  });

  it("become atoms where they are exact, constraints for the solver otherwise", () => {
    const [percent, count, , id] = extractSchema(target).params.map((p) => p.node);
    expect(declaredFor(percent!, "arg0", "Int")).toMatchObject({
      opaque: false,
      atoms: [{ kind: "num", v: "arg0", op: ">=", c: 0 }, { kind: "num", v: "arg0", op: "<=", c: 100 }],
    });
    expect(declaredFor(count!, "arg1", "Int")).toMatchObject({ opaque: true, atoms: [] });
    expect(declaredFor(id!, "arg3", "Int")!.atoms).toEqual([{ kind: "str", v: "arg3", op: "prefix", s: "ord_" }]);
    const schema = extractSchema(target);
    const a = compileAssumption('!(percent > 5) && id !== "x" && !id.endsWith("y") && id.length >= 2', schema);
    expect(a.atoms("Int")).toEqual([
      { kind: "num", v: "arg0", op: "<=", c: 5 },
      { kind: "str", v: "arg3", op: "ne", s: "x" },
      { kind: "str", v: "arg3", op: "notSuffix", s: "y" },
      { kind: "len", v: "arg3", op: ">=", c: 2 },
    ]);
    expect(compileAssumption("percent > count", schema).atoms("Int")).toBeUndefined();
    expect(compileAssumption("percent > 1 || percent < 0", schema).atoms("Int")).toBeUndefined();
  });

  it("hold for every input explored, and the bugs behind them are found", async () => {
    const s = await Session.create({ ...target, ledgerDir: temp(), replayOnV8: false });
    try {
      await s.explore({ maxRuns: 80, timeMs: 60_000 });
      for (const r of s.runs) expect(valid(r.input), JSON.stringify(r.input)).toBe(true);
      const messages = s.findings().map((f) => f.message).sort();
      expect(messages).toEqual(["free bulk order", "zero code on a long id"]);
      expect(s.runs.some((r) => (r.input.args[3] as string) === "ord_root")).toBe(true);
      // an assumption the refinement pass reads narrows further
      await s.assume("percent <= 40 && id.length >= 8");
      const before = s.runs.length;
      await s.explore({ maxRuns: 20, timeMs: 20_000 });
      for (const r of s.runs.slice(before - 1)) {
        expect(valid(r.input), JSON.stringify(r.input)).toBe(true);
        expect(r.input.args[0] as number).toBeLessThanOrEqual(40);
        expect((r.input.args[3] as string).length).toBeGreaterThanOrEqual(8);
      }
    } finally {
      await s.close();
    }
  }, 120_000);

  it("are ignored with typeRefinements: false", async () => {
    const s = await Session.create({ ...target, ledgerDir: temp(), replayOnV8: false, typeRefinements: false });
    try {
      await s.explore({ maxRuns: 40, timeMs: 30_000 });
      expect(s.runs.some((r) => !valid(r.input))).toBe(true);
      expect(s.findings().map((f) => f.message)).toContain("percent out of range");
    } finally {
      await s.close();
    }
  }, 60_000);

  it("reports predicates it cannot read, and explores without them", async () => {
    const dir = temp();
    const file = path.join(dir, "odd.ts");
    writeFileSync(
      file,
      `declare const refinementBrand: unique symbol;
       type Refined<B, P extends string> = B & { readonly [refinementBrand]: { readonly [K in P]: true } };
       export function f(s: Refined<string, "s === s.toLowerCase()">, n: Refined<number, "n > 5 && n < 3">, k: Refined<number, "k > 41">) {
         if (k === 42) throw new Error("answer");
       }`,
    );
    const s = await Session.create({ file, exportName: "f", ledgerDir: temp(), replayOnV8: false });
    try {
      const details = s.unmodeled().filter((e) => e.kind === "unmodeled-refinement").map((e) => e.detail);
      expect(details).toHaveLength(2);
      expect(details.join("\n")).toMatch(/toLowerCase[\s\S]*no value found/);
      const rep = await s.explore({ maxRuns: 20, timeMs: 20_000 });
      expect(rep.newFindings.map((f) => f.message)).toEqual(["answer"]);
      for (const r of s.runs) expect(r.input.args[2] as number).toBeGreaterThan(41);
    } finally {
      await s.close();
    }
  }, 60_000);
});
