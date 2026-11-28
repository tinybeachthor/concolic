import { mkdtempSync } from "node:fs";
import nodePath from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { Session } from "../src/index.ts";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const ex = (f: string) => nodePath.join(root, "examples", f);
const tmp = () => mkdtempSync(nodePath.join(tmpdir(), "concolic-"));

async function planted(exportName: string) {
  const s = await Session.create({ file: ex("text.ts"), exportName, ledgerDir: tmp() });
  try {
    const rep = await s.explore({ maxRuns: 300, timeMs: 60_000 });
    const bug = rep.newFindings.find((f) => f.message?.startsWith("planted"));
    return { bug, rep, unmodeled: s.unmodeled().map((e) => e.detail) };
  } finally {
    await s.close();
  }
}

describe("builtin models", () => {
  it("solves through RegExp.test, lastIndexOf and toLowerCase", async () => {
    const { bug, unmodeled } = await planted("parseFlag");
    expect(bug?.message).toBe("planted: dry-run=yes");
    const arg = bug!.args[0] as string;
    expect(arg.toLowerCase().startsWith("--dry-run=")).toBe(true);
    expect(bug!.v8?.verdict).toBe("confirmed");
    for (const name of ["test", "exec", "lastIndexOf", "toLowerCase"]) expect(unmodeled).not.toContain(name);
  });

  it("keeps array lengths symbolic through for...of", async () => {
    const { bug, unmodeled } = await planted("total");
    expect(bug?.message).toBe("planted: three items totalling 7");
    const items = bug!.args[0] as { qty: number }[];
    expect(items.length).toBe(3);
    expect(items.reduce((t, x) => t + x.qty, 0)).toBe(7);
    expect(unmodeled).not.toContain("values");
  });

  it("switches between the types of a primitive union", async () => {
    const { bug, rep } = await planted("strictness");
    expect(bug?.args).toEqual(["lax"]);
    expect(rep.coverage.sidesCovered).toBe(rep.coverage.sidesTotal);
  });
});
