import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fileURLToPath } from "node:url";
import { bundleTarget } from "../../frontend/src/index.ts";
import { Zygote, ZygotePool } from "../src/index.ts";

const examples = fileURLToPath(new URL("../../../examples/basic.ts", import.meta.url));

async function zygoteFor(exportName: string): Promise<Zygote> {
  const { bundlePath } = await bundleTarget({ file: examples, exportName });
  return Zygote.start(bundlePath);
}

describe("zygote", () => {
  const zs: Zygote[] = [];
  const open = async (name: string) => {
    const z = await zygoteFor(name);
    zs.push(z);
    return z;
  };
  afterAll(() => Promise.all(zs.map((z) => z.close())));

  it("returns values", async () => {
    const z = await open("add");
    const r = await z.run({ args: [2, 3] });
    expect(r.status).toBe("return");
    expect(r.value).toBe(5);
  });

  it("carries Unicode line separators, which end no protocol line", async () => {
    const z = await open("add");
    const r = await z.run({ args: ["a\u2028", "\u2029b"] });
    expect(r.value).toBe("a\u2028\u2029b");
  });

  it("reports thrown errors", async () => {
    const z = await open("classify");
    expect((await z.run({ args: [-1] })).value).toBe("negative");
    const r = await z.run({ args: [5000] });
    expect(r.status).toBe("throw");
    expect(r.error?.name).toBe("RangeError");
    expect(r.error?.message).toBe("too big: 5000");
  });

  it("awaits async targets", async () => {
    const z = await open("delayedDouble");
    const r = await z.run({ args: [21] });
    expect(r).toMatchObject({ status: "return", value: 42 });
  });

  it("times out runaway loops", async () => {
    const z = await open("spin");
    const r = await z.run({ args: [] }, { timeoutMs: 100 });
    expect(r.status).toBe("timeout");
  });

  it("isolates runs (each forks a fresh copy)", async () => {
    const z = await open("bump");
    const rs = await Promise.all([z.run({ args: [] }), z.run({ args: [] }), z.run({ args: [] })]);
    expect(rs.map((r) => r.value)).toEqual([1, 1, 1]);
  });
});

describe("pool", () => {
  let pool: ZygotePool;
  beforeAll(async () => {
    const { bundlePath } = await bundleTarget({ file: examples, exportName: "classify" });
    pool = await ZygotePool.start(bundlePath, 4);
  });
  afterAll(() => pool.close());

  it("spreads runs across zygotes", async () => {
    const inputs = Array.from({ length: 40 }, (_, i) => i - 5);
    const rs = await Promise.all(inputs.map((n) => pool.run({ args: [n] })));
    expect(rs.filter((r) => r.value === "negative")).toHaveLength(5);
    expect(new Set(pool.zygotes.map((z) => z.pid)).size).toBe(4);
  });
});
