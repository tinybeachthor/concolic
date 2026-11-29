// Parameter types beyond flat objects and arrays: each target in
// examples/shapes.ts has a bug that only a model of its type reaches.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import ts from "typescript";
import { jsLiteral, Session, type Seed, type SessionOptions } from "../src/index.ts";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const tmp = () => mkdtempSync(path.join(tmpdir(), "concolic-"));

async function explored(exportName: string, o: Partial<SessionOptions> = {}) {
  const s = await Session.create({ file: path.join(root, "examples/shapes.ts"), exportName, ledgerDir: tmp(), resume: true, verifyResumes: 1, ...o });
  try {
    const rep = await s.explore({ maxRuns: 400, timeMs: 60_000 });
    const planted = rep.newFindings.filter((f) => f.message?.startsWith("planted"));
    const other = rep.newFindings.filter((f) => !f.message?.startsWith("planted"));
    return { s, rep, planted, other, unmodeled: s.unmodeled() };
  } finally {
    await s.close();
  }
}

/** every planted bug found and confirmed on V8, and nothing else */
async function expectPlanted(exportName: string, messages: string[]) {
  const r = await explored(exportName);
  expect(r.planted.map((f) => f.message).sort()).toEqual(messages.map((m) => `planted: ${m}`).sort());
  expect(r.planted.map((f) => f.v8?.verdict)).toEqual(r.planted.map(() => "confirmed"));
  expect(r.other.map((f) => f.message)).toEqual([]);
  // every resumed run was repeated from the start and compared
  expect(r.s.resumeStats.mismatches).toBe(0);
  return r;
}

describe("rest parameters", () => {
  it("passes them one argument each, with a symbolic count", async () => {
    const { planted, unmodeled } = await expectPlanted("sum", ["three numbers adding to 42"]);
    expect((planted[0]!.input.args[1] as number[]).length).toBe(2);
    expect(unmodeled).toEqual([]);
  });

  it("exports a test that passes them one argument each", async () => {
    const s = await Session.create({ file: path.join(root, "examples/shapes.ts"), exportName: "sum", ledgerDir: tmp() });
    try {
      await s.runInput({ args: [40, [1, 1]], mocks: {} });
      const { code } = await s.exportTest(s.findings()[0]!.id, path.join(tmp(), "sum.test.ts"));
      expect(code).toContain("await sum(40, 1, 1);");
    } finally {
      await s.close();
    }
  });
});

describe("intersections and type parameters", () => {
  it("builds one object from an intersection", async () => {
    await expectPlanted("quota", ["root over quota"]);
  });

  it("ignores a symbol brand on an object", async () => {
    const { planted } = await expectPlanted("greet", ["the verified admin"]);
    expect(planted[0]!.input.args[0]).toEqual({ name: "admin" });
  });

  it("uses a type parameter's constraint", async () => {
    await expectPlanted("largest", ["two items, the larger 77"]);
  });
});

describe("tuples", () => {
  it("builds each element with its own type", async () => {
    await expectPlanted("point", ["the origin moved"]);
  });

  it("leaves optional elements out or fills them", async () => {
    await expectPlanted("range", ["a backwards range"]);
  });

  it("keeps the minimum length of a non-empty array", async () => {
    const { s } = await expectPlanted("head", ["three starting with nine"]);
    expect(s.runs.every((r) => (r.input.args[0] as unknown[]).length >= 1)).toBe(true);
  });
});

describe("unions", () => {
  it.each([
    ["tags", ["the wildcard", "root as second tag"]],
    ["source", ["ninety-nine retries"]],
    ["lookupBy", ["the reserved id", "nobody exactly"]],
    ["sized", ["depth 512", "vga"]],
    ["matcher", ["the empty group"]],
    ["label", ["a null name", "the anonymous name"]],
    ["measure", ["a hundred meters"]],
    ["payload", ["one with 77", "many starting with five"]],
  ])("explores every alternative of %s", async (name, messages) => {
    await expectPlanted(name, messages);
  });

  it("lists the members it generates nothing for", async () => {
    const { unmodeled } = await explored("matcher");
    expect(unmodeled.map((e) => `${e.kind} ${e.detail}`)).toContain("unmodeled-type pattern: RegExp");
  });

  it("keeps each variant's own domain for a shared field name", async () => {
    await expectPlanted("cup", ["the largest cup"]);
  });
});

describe("dates", () => {
  it.each([
    ["stay", ["leaving before arriving", "forty-five nights"]],
    ["elapsed", ["a late odd interval"]],
    ["opening", ["sunday night"]],
    ["parsed", ["an invalid date", "the epoch"]],
    ["since", ["now", "the second day"]],
  ])("explores %s", async (name, messages) => {
    await expectPlanted(name, messages);
  });
});

describe("maps and sets", () => {
  it.each([
    ["price", ["a gift without a price", "negative tax"]],
    ["transfer", ["triple balance"]],
    ["inventory", ["three items totalling 100", "item eight is largest"]],
    ["roles", ["admin with one more", "three of the same"]],
    ["status", ["the teapot"]],
  ])("explores %s", async (name, messages) => {
    await expectPlanted(name, messages);
  });

  it("exports a test that builds them", async () => {
    const s = await Session.create({ file: path.join(root, "examples/shapes.ts"), exportName: "price", ledgerDir: tmp() });
    try {
      await s.runInput({ args: [{ $map: [["tax", -1]] }, "tax"], mocks: {} });
      const { code } = await s.exportTest(s.findings()[0]!.id, path.join(tmp(), "price.test.ts"));
      expect(code).toContain(`await price(new Map([["tax", -1]]), "tax");`);
    } finally {
      await s.close();
    }
  });
});

describe("resumed runs", () => {
  it("refresh Date times and collection values", async () => {
    let resumed = 0;
    for (const name of ["elapsed", "transfer", "inventory", "stay"]) {
      const { s } = await explored(name);
      expect([name, s.resumeStats.mismatches]).toEqual([name, 0]);
      resumed += s.resumeStats.resumed;
    }
    expect(resumed).toBeGreaterThan(0);
  });
});

describe("seeds", () => {
  const seed = (args: unknown[]): Seed => ({ input: { args, mocks: {} }, kind: "test", source: JSON.stringify(args), call: true });
  const open = (exportName: string) =>
    Session.create({ file: path.join(root, "examples/shapes.ts"), exportName, ledgerDir: tmp(), replayOnV8: false });

  it("gathers a call's rest arguments", async () => {
    const s = await open("sum");
    try {
      const added = await s.addSeeds([seed([1, 2, 3]), seed([4])]);
      expect(added.run).toBe(2);
      expect(s.runs.filter((r) => r.seed).map((r) => r.input.args)).toEqual([[4, []], [1, [2, 3]]]);
    } finally {
      await s.close();
    }
  });

  it("runs and varies captured Maps", async () => {
    const s = await open("inventory");
    try {
      const stock = { $map: Array.from({ length: 8 }, (_, i) => [i + 20, { count: 1 }]) };
      const added = await s.addSeeds([seed([stock])]);
      expect(added.run).toBe(1);
      expect(s.schema.params[0]!.node).toMatchObject({ kind: "map", maxLength: 8 });
      await s.explore({ maxRuns: 100 });
      expect(s.findings().map((f) => f.message)).toContain("planted: three items totalling 100");
    } finally {
      await s.close();
    }
  });

  it("varies a seeded value of a union", async () => {
    const s = await open("source");
    try {
      await s.addSeeds([seed([{ url: "x:", retries: 1 }])]);
      await s.explore({ maxRuns: 100 });
      expect(s.findings().map((f) => f.message)).toContain("planted: ninety-nine retries");
    } finally {
      await s.close();
    }
  });
});

describe("assumptions on unions", () => {
  const open = (exportName: string) => Session.create({ file: path.join(root, "examples/shapes.ts"), exportName, ledgerDir: tmp() });

  it("accepts the fields of a union's only object", async () => {
    const s = await open("source");
    try {
      await s.assume("input.retries > 100");
      await s.explore({ maxRuns: 60 });
      expect(s.findings().map((f) => f.message)).not.toContain("planted: ninety-nine retries");
    } finally {
      await s.close();
    }
  });

  it("refuses a field the alternatives type differently", async () => {
    const s = await open("cup");
    try {
      await expect(s.assume("c.size > 1")).rejects.toThrow(/typed differently by the alternatives/);
    } finally {
      await s.close();
    }
  });
});

describe("declared types", () => {
  const file = path.join(root, "examples/shapes.ts");
  const program = ts.createSourceFile(file, ts.sys.readFile(file)!, ts.ScriptTarget.Latest);
  const targets = program.statements.flatMap((s) => (ts.isFunctionDeclaration(s) && s.name ? [s.name.text] : []));

  it("are never widened: every input exploration makes type-checks", async () => {
    const calls: string[] = [];
    for (const name of targets) {
      const { s } = await explored(name, { replayOnV8: false, verifyResumes: 0 });
      const rest = !!s.schema.params.at(-1)?.rest;
      for (const r of s.runs) {
        const args = rest ? [...r.input.args.slice(0, -1), ...(r.input.args.at(-1) as unknown[])] : r.input.args;
        calls.push(`check<Plain<Parameters<typeof t.${name}>>>([${args.map(jsLiteral).join(", ")}]);`);
      }
    }
    expect(calls.length).toBeGreaterThan(targets.length * 2);
    const dir = tmp();
    const out = path.join(dir, "calls.ts");
    // brands are not values: compare with the parameter types without them
    ts.sys.writeFile(
      out,
      [
        `import type * as t from ${JSON.stringify(file)};`,
        `type Plain<T> = T extends number ? T extends object ? number : T`,
        `  : T extends string ? T extends object ? string : T`,
        `  : T extends readonly unknown[] ? { [K in keyof T]: Plain<T[K]> }`,
        `  : T extends object ? { [K in keyof T as K extends symbol ? never : K]: Plain<T[K]> } : T;`,
        `declare function check<T>(args: T): void;`,
        ...calls,
        ``,
      ].join("\n"),
    );
    const checked = ts.createProgram([out], { strict: true, noEmit: true, target: ts.ScriptTarget.ES2022, allowImportingTsExtensions: true, module: ts.ModuleKind.NodeNext, types: [] });
    const errors = ts.getPreEmitDiagnostics(checked).map((d) => {
      const line = d.file && d.start !== undefined ? d.file.text.slice(d.file.text.lastIndexOf("\n", d.start) + 1, d.file.text.indexOf("\n", d.start)) : "";
      return `${line} ${ts.flattenDiagnosticMessageText(d.messageText, " ")}`;
    });
    expect(errors.slice(0, 5)).toEqual([]);
  }, 180_000);
});
