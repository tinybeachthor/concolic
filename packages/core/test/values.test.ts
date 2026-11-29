// The controller and both harnesses must agree on what an input value is, for
// any schema: random schemas, random values of them.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  altIndex,
  altsOf,
  bundleReplay,
  bundleTarget,
  defaultValue,
  misfit,
  UNDEFINED,
  type SchemaNode,
  type TargetSchema,
} from "../../frontend/src/index.ts";
import { replayOnNode, ZygotePool } from "../src/index.ts";

let state = 7;
/** a seeded generator, so a failure repeats */
const random = (n: number) => {
  state = (Math.imul(state, 48271) >>> 0) % 2147483647 || 1;
  return state % n;
};
const pick = <T>(xs: T[]): T => xs[random(xs.length)]!;
const many = <T>(n: number, make: (i: number) => T) => Array.from({ length: n }, (_, i) => make(i));

function primitive(): SchemaNode {
  return pick<() => SchemaNode>([
    () => ({ kind: "boolean" }),
    () => ({ kind: "number" }),
    () => ({ kind: "number", literals: [3, 5] }),
    () => ({ kind: "string" }),
    () => ({ kind: "string", literals: ["a", "b"] }),
  ])();
}

function schema(depth: number): SchemaNode {
  if (depth > 2) return primitive();
  const object = (): SchemaNode => ({
    kind: "object",
    fields: many(1 + random(3), (i) => {
      const node = schema(depth + 1);
      const maybe: SchemaNode = node.kind === "optional" ? node : { kind: "optional", inner: node, absent: "undefined" };
      return { name: `${pick(["p", "q", "r"])}${i}`, node: random(4) ? node : maybe };
    }),
  });
  const kinds: (() => SchemaNode)[] = [
    primitive,
    object,
    () => ({ kind: "array", element: schema(depth + 1), maxLength: 4, ...(random(2) ? { minLength: 1 + random(2) } : {}) }),
    () => ({ kind: "tuple", elements: many(1 + random(3), () => schema(depth + 1)) }),
    () => altsOf(many(2 + random(3), () => (random(5) ? schema(depth + 1) : { kind: "null" })))!,
    () => {
      const inner = schema(depth + 1);
      return inner.kind === "optional" || inner.kind === "null" ? inner : { kind: "optional", inner, absent: pick(["null", "undefined"]) };
    },
  ];
  return pick(kinds)();
}

function value(node: SchemaNode): unknown {
  switch (node.kind) {
    case "boolean":
      return !!random(2);
    case "number":
      return node.literals ? pick(node.literals) : random(100) - 50;
    case "string":
      return node.literals ? pick(node.literals) : pick(["", "x", "yz"]);
    case "null":
      return null;
    case "object":
      return Object.fromEntries(node.fields.map((f) => [f.name, value(f.node)]));
    case "array": {
      const min = node.minLength ?? 0;
      return many(min + random(node.maxLength - min + 1), () => value(node.element));
    }
    case "tuple":
      return node.elements.map(value);
    case "union":
      return value(pick(node.variants).node);
    case "alts":
      return value(pick(node.alts));
    case "optional":
      return random(3) ? value(node.inner) : node.absent === "null" ? null : UNDEFINED;
    case "unsupported":
      return UNDEFINED;
  }
}

function* alternatives(node: SchemaNode): Generator<Extract<SchemaNode, { kind: "alts" }>> {
  if (node.kind === "alts") {
    yield node;
    for (const a of node.alts) yield* alternatives(a);
  } else if (node.kind === "object") for (const f of node.fields) yield* alternatives(f.node);
  else if (node.kind === "array") yield* alternatives(node.element);
  else if (node.kind === "tuple") for (const e of node.elements) yield* alternatives(e);
  else if (node.kind === "optional") yield* alternatives(node.inner);
}

describe("input values", () => {
  const nodes = many(60, () => schema(0));

  it("recognises each alternative's default value", () => {
    let checked = 0;
    for (const node of nodes) {
      for (const alts of alternatives(node)) {
        alts.alts.forEach((a, i) => {
          expect([JSON.stringify(alts), altIndex(alts, defaultValue(a))]).toEqual([JSON.stringify(alts), i]);
          checked++;
        });
      }
      expect(misfit(node, defaultValue(node), "default")).toBeUndefined();
    }
    expect(checked).toBeGreaterThan(30);
  });

  it("reach the target unchanged in the engine and on Node", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "concolic-values-"));
    const file = path.join(dir, "echo.ts");
    writeFileSync(file, "export function echo(...args: unknown[]) { return args; }\n");
    const target: TargetSchema = {
      file,
      exportName: "echo",
      line: 1,
      params: nodes.map((node, i) => ({ name: `p${i}`, varName: `arg${i}`, node, type: node.kind, tsType: node.kind, optional: false })),
    };
    const { bundlePath } = await bundleTarget({ file, exportName: "echo" }, { schema: target, outDir: dir });
    const replay = await bundleReplay(target, { outDir: dir });
    const pool = await ZygotePool.start(bundlePath, 1);
    try {
      for (let run = 0; run < 12; run++) {
        const args = nodes.map(value);
        args.forEach((a, i) => expect(misfit(nodes[i]!, a, `p${i}`)).toBeUndefined());
        const engine = await pool.run({ args, mocks: {} });
        expect(engine.error).toBeUndefined();
        expect(engine.value).toEqual(args);
        const node = await replayOnNode(replay, { args, mocks: {} }, 10_000);
        expect(node.value).toEqual(args);
      }
    } finally {
      await pool.close();
    }
  });
});
