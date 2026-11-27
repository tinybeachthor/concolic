import { describe, expect, it } from "vitest";
import { fileURLToPath } from "node:url";
import { defaultArgs, extractSchema } from "../src/index.ts";

const ex = (f: string) => fileURLToPath(new URL(`../../../examples/${f}`, import.meta.url));

describe("extractSchema", () => {
  it("reads number and boolean parameters", () => {
    const s = extractSchema({ file: ex("classify.ts"), exportName: "quote" });
    expect(s.params.map((p) => [p.name, p.type, p.varName])).toEqual([
      ["age", "number", "arg0"],
      ["member", "boolean", "arg1"],
      ["items", "number", "arg2"],
    ]);
    expect(defaultArgs(s)).toEqual([0, false, 0]);
  });

  it("marks optional and unsupported parameters", () => {
    const s = extractSchema({ file: ex("bits.ts"), exportName: "checksum" });
    expect(s.params[2]).toMatchObject({ name: "strict", type: "boolean", optional: true });
    const l = extractSchema({ file: ex("bits.ts"), exportName: "label" });
    expect(l.params[1]).toMatchObject({ name: "name", type: "unsupported", tsType: "string" });
  });

  it("rejects unknown exports", () => {
    expect(() => extractSchema({ file: ex("bits.ts"), exportName: "nope" })).toThrow(/no export named nope/);
  });
});
