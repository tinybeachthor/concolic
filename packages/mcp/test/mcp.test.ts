// Drives the MCP server over stdio the way an agent would: explore, read
// the report, steer (triage, mock, assume, focus), explore again.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const work = mkdtempSync(path.join(tmpdir(), "concolic-mcp-"));

let client: Client;

async function call(name: string, args: Record<string, unknown> = {}): Promise<any> {
  const r = (await client.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean };
  const body = r.content[0]!.text;
  if (r.isError) throw new Error(body);
  return JSON.parse(body);
}

beforeAll(async () => {
  client = new Client({ name: "test-agent", version: "0.0.0" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [path.join(root, "packages/mcp/src/main.ts")],
      cwd: root,
      env: { ...process.env, CONCOLIC_LEDGER_DIR: path.join(work, "ledger") } as Record<string, string>,
    }),
  );
});

afterAll(async () => {
  await client?.close();
});

describe("MCP server", () => {
  it("lists its tools and instructions", async () => {
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name);
    for (const n of ["open_target", "explore", "triage", "mock", "assume", "focus", "frontier", "explain", "export_test"]) {
      expect(names).toContain(n);
    }
    expect(client.getInstructions()).toMatch(/open_target -> explore/);
  });

  it("opens a target with mutation turned off", async () => {
    // split is not modeled: only a mutated input gets past it
    const file = path.join(work, "split.ts");
    writeFileSync(file, `export function run(line: string): number {
  if (line.split(":").length > 1) throw new Error("planted: split");
  return 0;
}
`);
    const errors = async (extra: Record<string, unknown>) => {
      await call("open_target", { file, export: "run", ...extra });
      const rep = await call("explore", { until: "plateau" });
      return rep.new_findings.map((f: { error: string }) => f.error);
    };
    expect(await errors({ mutate: false })).toEqual([]);
    expect(await errors({})).toEqual(["Error: planted: split"]);
  });

  it("is steered to a bug behind a dependency", async () => {
    const opened = await call("open_target", { file: "examples/pricing/checkout.ts", export: "checkout" });
    expect(opened.params.map((p: { name: string }) => p.name)).toEqual(["userId", "cart"]);

    // 1. plain exploration stops at the dependency that needs a database
    let rep = await call("explore", { max_runs: 50 });
    const errors = rep.new_findings.map((f: { error: string }) => f.error);
    expect(errors).toContain("Error: bad user id");
    expect(errors.some((e: string) => e.includes("no database connection"))).toBe(true);
    expect(errors.some((e: string) => e.includes("planted"))).toBe(false);

    // 2. the id check is input validation, not a bug
    const badId = rep.new_findings.find((f: { error: string }) => f.error === "Error: bad user id");
    expect((await call("triage", { finding_id: badId.id, status: "expected", note: "validation" })).triage).toBe("expected");

    // 3. mock the dependency and explore again
    const mocked = await call("mock", { module: "examples/pricing/limits.ts", export: "loadLimits" });
    expect(mocked.async).toBe(true);
    rep = await call("explore", { max_runs: 300 });
    const planted = rep.new_findings.find((f: { error: string }) => f.error.includes("planted: fraud check misfires"));
    expect(planted).toBeDefined();
    expect(rep.new_findings.some((f: { error: string }) => f.error === "Error: bad user id")).toBe(false);
    expect(planted.input["loadLimits() returns"][0]).toMatch(/tier: "enterprise"/);

    // 4. explain and export
    const ex = await call("explain", { finding_id: planted.id });
    expect(ex.path.join("\n")).toMatch(/loadLimits\(\)#0\.tier === "enterprise"/);
    const out = path.join(work, "tests", "checkout.test.ts");
    const exported = await call("export_test", { finding_id: planted.id, out_file: out });
    expect(existsSync(out)).toBe(true);
    expect(exported.code).toMatch(/vi\.mock\(.*limits\.ts/);
    expect(exported.code).toMatch(/mockResolvedValueOnce\(\{ maxItems: \d+, tier: "enterprise"/);

    // 5. the triage decision is on disk
    const ledger = readFileSync(path.join(work, "ledger", "examples__pricing__checkout.ts#checkout.json"), "utf8");
    expect(ledger).toMatch(/"triage": "expected"/);
  });

  it("applies assumptions and focus", async () => {
    await call("open_target", { file: "examples/orders.ts", export: "orderTotal" });
    const a = await call("assume", { expr: 'order.items.length === 3 && order.shipping.kind === "delivery"' });
    expect(a.seed.input.order).toMatch(/kind: "delivery"/);
    expect(a.seed.input.order.match(/sku:/g)).toHaveLength(3);

    await expect(call("assume", { expr: "order.items.length > 10" })).rejects.toThrow(/unsatisfiable/);
    await expect(call("assume", { expr: "nope > 1" })).rejects.toThrow(/unknown input: nope/);

    const focus = await call("focus", { start_line: 28, end_line: 32 });
    expect(focus.branches).toBeGreaterThan(0);
    const rep = await call("explore", { max_runs: 200 });
    expect(rep.focus.fullyCovered).toBe(rep.focus.branches);
    expect(rep.new_findings.some((f: { error: string }) => f.error.includes("planted: free express order"))).toBe(true);

    const st = await call("status");
    expect(st.assumptions).toEqual([{ id: a.assumption_id, expr: 'order.items.length === 3 && order.shipping.kind === "delivery"' }]);
    const cov = await call("coverage");
    expect(cov.find((b: { line: number }) => b.line === 29).reached).toBe(true);
  });

  it("seeds from tests, suggests conditions and uses validation schemas", async () => {
    const project = "packages/core/test/fixtures/seeds/project";
    await call("open_target", { file: `${project}/src/target.ts`, export: "price" });
    const seeded = await call("seed_from_tests", { root: project, runner: "vitest" });
    expect(seeded.capture).toMatchObject({ runners: ["vitest"], calls_of_passing_tests: 4 });
    expect(seeded.seeds_run).toBe(4);
    expect(seeded.seeds.expected_findings).toBe(1);
    expect(seeded.seeds.hint).toContain("../src/db.ts");
    const suggestions = await call("suggestions");
    expect(suggestions).toContainEqual(expect.objectContaining({ kind: "precondition", expr: "!(order.qty < 1)", usable: true }));
    const rep = await call("explore", { max_runs: 20 });
    expect(rep.seeds.runs).toEqual({ test: 4, schema: 0 });

    const opened = await call("open_target", { file: "packages/core/test/fixtures/validators/targets.ts", export: "account" });
    expect(opened.validation_schemas).toEqual([{ name: "Account", param: "raw", how: "call" }]);
    const explored = await call("explore", { max_runs: 60 });
    expect(explored.new_findings.map((f: { error: string }) => f.error)).toEqual(["Error: planted: seats"]);
  });
});
