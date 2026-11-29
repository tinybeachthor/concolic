import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { extractSchema } from "../../frontend/src/index.ts";
import { loadValidators, nodeFromJsonSchema, Session, validValues, type SessionOptions } from "../src/index.ts";

const file = fileURLToPath(new URL("./fixtures/validators/targets.ts", import.meta.url));

const open = (exportName: string, o: Partial<SessionOptions> = {}) =>
  Session.create({ file, exportName, ledgerDir: mkdtempSync(path.join(tmpdir(), "concolic-validators-")), ...o });

async function explored(exportName: string, o: Partial<SessionOptions> = {}, maxRuns = 120) {
  const s = await open(exportName, o);
  const rep = await s.explore({ maxRuns, timeMs: 30_000 });
  return { s, rep, messages: s.findings().map((f) => f.message) };
}

describe("finding validators", () => {
  const refs = (exportName: string) => extractSchema({ file, exportName }).validators;

  it("reads parse calls, compiled validators and inferred types", () => {
    expect(refs("account")).toMatchObject([{ param: 0, path: [], expr: "Account", how: "call", module: expect.stringContaining("schemas.ts") }]);
    expect(refs("event")).toMatchObject([{ param: 0, expr: "Event", how: "call" }]);
    expect(refs("inline")).toMatchObject([{ param: 0, path: ["body"], how: "call", expr: expect.stringContaining("z.object") }]);
    expect(refs("zod3")).toMatchObject([{ expr: "Old" }]);
    expect(refs("viaAjv")).toMatchObject([{ param: 0, how: "call" }]);
    expect(refs("typed")).toMatchObject([{ param: 0, expr: "Account", how: "type" }]);
  });
});

describe("validators in a session", () => {
  it("gets past parse, which exploration alone does not", async () => {
    const without = await explored("account", { validators: false });
    const withSchema = await explored("account");
    try {
      expect(without.messages).not.toContain("planted: seats");
      expect(withSchema.s.validatorSummary()).toEqual([{ name: "Account", param: "raw", how: "call" }]);
      expect(withSchema.s.validatorErrors).toEqual([]);
      expect(withSchema.messages).toContain("planted: seats");
      expect(withSchema.rep.seeds!.runs.schema).toBeGreaterThan(0);
      // a rejected input is still reached, and expected
      const rejection = withSchema.s.findings().find((f) => f.name === "ZodError")!;
      expect(rejection).toMatchObject({ triage: "expected", expectedBy: "schema Account", note: "rejected by schema Account" });
      expect(withSchema.rep.newFindings.map((f) => f.name)).toEqual(["Error"]);
      expect(withSchema.rep.newFindings[0]!.v8?.verdict).toBe("confirmed");
    } finally {
      await without.s.close();
      await withSchema.s.close();
    }
  });

  for (const [exportName, planted] of [
    ["event", "planted: event"],
    ["inline", "planted: inline"],
    ["zod3", "planted: zod3"],
    ["viaAjv", "planted: ajv"],
    ["either", "planted: all"],
    ["either", "planted: count"],
    ["booking", "planted: booking"],
    ["typed", "planted: typed"],
  ] as const) {
    it(`reaches the planted bug of ${exportName}()`, async () => {
      const { s, messages } = await explored(exportName, { replayOnV8: false }, 200);
      try {
        expect(s.validatorErrors).toEqual([]);
        expect(messages).toContain(planted);
      } finally {
        await s.close();
      }
    });
  }

  it("keeps a validation error about other data as a finding", async () => {
    const { s } = await explored("other", { replayOnV8: false });
    try {
      const errors = s.findings().filter((f) => f.name === "ZodError");
      expect(errors.map((f) => f.triage).sort()).toEqual(["expected", "new"]);
    } finally {
      await s.close();
    }
  });

  it("goes on without a schema that cannot be read", async () => {
    const { s, rep } = await explored("custom", {}, 5);
    try {
      expect(s.validatorErrors.join()).toContain("schema Custom: no JSON Schema form");
      expect(s.schema.params[0]!.node.kind).toBe("unsupported");
      expect(s.seedReport()).toBeUndefined();
      expect(rep.runs).toBeGreaterThan(0);
    } finally {
      await s.close();
    }
  });
});

describe("other libraries", () => {
  it("reads ArkType and TypeBox shaped schemas and says what is missing", async () => {
    const stubs = fileURLToPath(new URL("./fixtures/validators/stubs.ts", import.meta.url));
    const refs = extractSchema({ file: stubs, exportName: "stubs" }).validators!;
    expect(refs.map((r) => [r.expr, r.param])).toEqual([["Ark", 0], ["Box", 1], ["Vali", 2]]);
    const v = await loadValidators(refs, { outDir: mkdtempSync(path.join(tmpdir(), "concolic-stubs-")) });
    expect(v.loaded.map((x) => x.ref.expr)).toEqual(["Ark", "Box"]);
    expect(v.errors.join()).toContain("schema Vali");
    expect(await v.check([{ schema: 0, value: { n: 9 } }, { schema: 0, value: { n: 1 } }, { schema: 1, value: { n: 9 } }, { schema: 1, value: {} }])).toEqual([true, false, true, false]);
  });
});

describe("JSON Schema", () => {
  const solve = async () => undefined;

  it("keeps value constraints out of the shape", () => {
    expect(nodeFromJsonSchema({ type: "integer", minimum: 3 })).toEqual({ kind: "number" });
    expect(nodeFromJsonSchema({ type: "string", enum: ["a", "b"] })).toEqual({ kind: "string" });
    expect(nodeFromJsonSchema({ type: ["string", "null"] })).toEqual({ kind: "optional", inner: { kind: "string" }, absent: "null" });
    expect(
      nodeFromJsonSchema({ $ref: "#/$defs/n", $defs: { n: { type: "object", properties: { k: { type: "number" } } } } }),
    ).toMatchObject({ kind: "object", fields: [{ name: "k", node: { kind: "optional" } }] });
  });

  it("generates accepted values, one per alternative", async () => {
    const values = await validValues(
      {
        type: "object",
        required: ["kind", "n"],
        properties: { kind: { enum: ["a", "b", "c"] }, n: { type: "integer", minimum: 5 }, extra: { type: "boolean" } },
      },
      solve,
    );
    expect(values.length).toBeLessThanOrEqual(8);
    expect(new Set(values.map((v) => (v as { kind: string }).kind))).toEqual(new Set(["a", "b", "c"]));
    expect(values.some((v) => !("extra" in (v as object)))).toBe(true);
    expect(values.every((v) => (v as { n: number }).n >= 5)).toBe(true);
  });
});
