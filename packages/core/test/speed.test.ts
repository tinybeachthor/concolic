// Solver speedups must not change what exploration finds: each is compared
// against a session with it turned off.
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import nodePath from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { metrics, Session, SolverPortfolio, Solver, type SessionOptions } from "../src/index.ts";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const tmp = () => mkdtempSync(nodePath.join(tmpdir(), "concolic-"));

const TARGETS: [string, string][] = [
  ["classify.ts", "quote"],
  ["strings.ts", "parseDuration"],
  ["orders.ts", "orderTotal"],
  ["deep.ts", "pipeline"],
  ["text.ts", "parseFlag"],
];

async function outcome(file: string, exportName: string, extra: Partial<SessionOptions>) {
  const s = await Session.create({
    file: nodePath.join(root, "examples", file),
    exportName,
    ledgerDir: tmp(),
    replayOnV8: false,
    resume: false,
    ...extra,
  });
  try {
    const rep = await s.explore({ maxRuns: 400, timeMs: 30_000 });
    return {
      rep,
      covered: rep.coverage.sidesCovered,
      findings: s
        .findings()
        .map((f) => `${f.kind}:${f.name}:${f.location?.line}`)
        .sort(),
    };
  } finally {
    await s.close();
  }
}

describe("query cache", () => {
  it("answers a repeated exploration from the cache file", async () => {
    const cacheDir = tmp();
    // without refinement, which answers most of these before the cache
    const first = await outcome("orders.ts", "orderTotal", { cacheDir, refine: false });
    const second = await outcome("orders.ts", "orderTotal", { cacheDir, refine: false });
    expect(first.rep.solver.calls).toBeGreaterThan(20);
    expect(second.rep.solver.calls).toBe(0);
    expect(second.rep.solver.cacheHits.exact + second.rep.solver.cacheHits.core).toBeGreaterThan(20);
    expect(second.covered).toBe(first.covered);
    expect(second.findings).toEqual(first.findings);
  });

  for (const [file, exp] of TARGETS) {
    it(`finds the same with and without cache and cores on ${exp}`, async () => {
      const off = await outcome(file, exp, { cache: false, unsatCores: false });
      const on = await outcome(file, exp, {});
      expect(on.covered).toBe(off.covered);
      expect(on.findings).toEqual(off.findings);
    });
  }
});

describe("concretization", () => {
  it("runs inputs the focus does not depend on concrete, and still covers the focus", async () => {
    const file = nodePath.join(root, "examples/orders.ts");
    const lines = (await import("node:fs")).readFileSync(file, "utf8").split("\n");
    const startLine = lines.findIndex((l) => l.includes("order.coupon !== undefined")) + 1;
    const endLine = lines.findIndex((l) => l.includes('"bad coupon"')) + 1;
    const s = await Session.create({ file, exportName: "orderTotal", ledgerDir: tmp(), replayOnV8: false });
    try {
      s.setFocus({ file, startLine, endLine });
      const rep = await s.explore({ maxRuns: 200, timeMs: 30_000 });
      expect(rep.focus!.fullyCovered).toBe(rep.focus!.branches);
      // inputs only computed with (item prices) run concrete; the coupon and
      // everything branched on in orderTotal itself stay symbolic
      const concrete = s.concreteInputs() ?? [];
      expect(concrete.length).toBeGreaterThan(0);
      expect(concrete.some((n) => n.startsWith("arg0.coupon") || n === "arg0.id")).toBe(false);
      // runs after the focus was reached trace only the coupon
      const last = s.runs.at(-1)!;
      expect(last.sym!.vars.map((v) => v.name).every((n) => !concrete.includes(n))).toBe(true);
    } finally {
      await s.close();
    }
  });
});

describe("parallel workers", () => {
  for (const [file, exp] of TARGETS) {
    it(`finds the same with 4 workers on ${exp}`, async () => {
      const one = await outcome(file, exp, { workers: 1 });
      const four = await outcome(file, exp, { workers: 4 });
      expect(four.covered).toBe(one.covered);
      expect(four.findings).toEqual(one.findings);
    });
  }
});

describe("plateau stop", () => {
  const plateau = async (mutate: boolean) => {
    const s = await Session.create({
      file: nodePath.join(root, "examples/real/cookie/harness.ts"),
      exportName: "parseSetCookieTarget",
      ledgerDir: tmp(),
      replayOnV8: false,
      mutate,
    });
    try {
      const rep = await s.explore({ stopWhen: "plateau", plateauRuns: 40, maxRuns: 5000, timeMs: 60_000 });
      expect(rep.stopped).toBe("plateau");
      expect(rep.runs).toBeLessThan(1000);
      return rep.coverage;
    } finally {
      await s.close();
    }
  };

  it("stops once runs stop adding coverage, with every side covered", async () => {
    const solved = await plateau(false);
    expect(solved.sidesCovered).toBe(solved.sidesTotal);
  });

  it("goes further with mutation, past what solving alone discovers", async () => {
    const solved = await plateau(false);
    const mutated = await plateau(true);
    expect(mutated.sidesCovered).toBeGreaterThan(solved.sidesTotal);
  });
});

describe("bit-vector encoding", () => {
  for (const [file, exp] of TARGETS) {
    it(`finds the same with and without it on ${exp}`, async () => {
      const off = await outcome(file, exp, { bv: false });
      const on = await outcome(file, exp, { bv: true });
      expect(on.covered).toBe(off.covered);
      expect(on.findings).toEqual(off.findings);
    });
  }
});

describe("optimistic solving", () => {
  it.each([true, false])("reaches a side the item's path rules out (optimistic: %s)", async (optimistic) => {
    const file = nodePath.join(tmp(), "pick.ts");
    writeFileSync(
      file,
      `function code(n: number): string {
  if (n === 7) return "seven";
  return "other";
}
export function pick(x: number): string {
  if (x > 100) return code(x);
  return "low " + code(x);
}
`,
    );
    const s = await Session.create({ file, exportName: "pick", ledgerDir: tmp(), replayOnV8: false, resume: false, optimistic });
    try {
      await s.runInput([200]);
      // past x > 100, x === 7 cannot hold; on the other path it can
      const wanted = s.frontier().find((f) => f.want === "x === 7")!;
      const { item, run } = await s.exploreItem(wanted.id);
      expect(item.status).toBe("infeasible");
      expect(run?.value).toBe(optimistic ? "low seven" : undefined);
    } finally {
      await s.close();
    }
  });
});

describe("slicing", () => {
  for (const [file, exp] of TARGETS) {
    it(`finds the same on ${exp}`, async () => {
      const off = await outcome(file, exp, { slice: false });
      const on = await outcome(file, exp, { slice: true });
      expect(on.covered).toBe(off.covered);
      expect(on.findings).toEqual(off.findings);
      expect(on.rep.frontier.diverged).toBeLessThanOrEqual(off.rep.frontier.diverged);
      expect(on.rep.solver.assertsSliced).toBeLessThanOrEqual(on.rep.solver.assertsFull);
    });
  }
});

describe("refinement", () => {
  for (const [file, exp] of TARGETS) {
    it(`finds the same with and without it on ${exp}`, async () => {
      const off = await outcome(file, exp, { refine: false });
      // by default and with the lazy stage
      for (const extra of [{}, { refineRounds: 3 }]) {
        const on = await outcome(file, exp, extra);
        expect(on.covered).toBe(off.covered);
        expect(on.findings).toEqual(off.findings);
        expect(on.rep.solver.assertsRefined).toBeLessThanOrEqual(on.rep.solver.assertsSliced);
        expect(on.rep.solver.refine.queries).toBeGreaterThan(0);
      }
      expect(off.rep.solver.refine.queries).toBe(0);
    });
  }
});

/** a one-function target written to a temporary directory */
function target(source: string): string {
  const file = nodePath.join(tmp(), "target.ts");
  writeFileSync(file, source);
  return file;
}

describe("core lifting", () => {
  it("does not repeat a lift that failed", async () => {
    // unsat within the tiny and the small tier, sat beyond: both tiers' cores
    // are the same condition once their size bounds are dropped
    const file = target(`export function far(s: string) { return s.indexOf("x") > 14 ? 1 : 0; }`);
    const s = await Session.create({ file, exportName: "far", ledgerDir: tmp(), replayOnV8: false, refine: false });
    try {
      const rep = await s.explore({ maxRuns: 20 });
      expect(rep.coverage.sidesCovered).toBe(rep.coverage.sidesTotal);
      expect(rep.solver.lifts.n).toBeGreaterThan(0);
      expect(rep.solver.lifts.proven).toBe(0);
      expect(rep.solver.cacheHits.lift).toBeGreaterThan(0);
    } finally {
      await s.close();
    }
  });

  const cvc5 = spawnSync("cvc5", ["--version"], { stdio: "ignore" }).status === 0;
  it.skipIf(!cvc5)("gives each solver its own budget, also after another gave up", async () => {
    // 6 pigeons in 5 holes: quick with a budget, not within 1 ms
    const n = 6;
    const at = (p: number, h: number) => `p${p}h${h}`;
    const pigeons = [...Array(n).keys()];
    const holes = pigeons.slice(1);
    const decls = pigeons.flatMap((p) => holes.map((h) => `(declare-const ${at(p, h)} Bool)`));
    const asserts = [
      ...pigeons.map((p) => `(or ${holes.map((h) => at(p, h)).join(" ")})`),
      ...holes.flatMap((h) =>
        pigeons.flatMap((p) => pigeons.slice(p + 1).map((q) => `(not (and ${at(p, h)} ${at(q, h)}))`)),
      ),
    ];
    const portfolio = new SolverPortfolio([new Solver({ kind: "z3" }), new Solver({ kind: "cvc5" })]);
    try {
      const r = await portfolio.check(decls, asserts, [], { timeoutMs: 1, budgets: { z3: 1, cvc5: 5000 } });
      expect(r.status).toBe("unsat");
      expect(r.solver).toBe("cvc5");
    } finally {
      portfolio.close();
    }
  });
});

describe("retry budgets", () => {
  // two branches that factor a semiprime: within these budgets, unknown
  const source = `
    export function factors(a: number, b: number, c: number, d: number) {
      if (a > 1 && b > 1 && a * b === 999985999949) return 1;
      if (c > 1 && d > 1 && c * d === 999962000357) return 2;
      return 0;
    }`;

  async function run(extra: Partial<SessionOptions>, hardPass = true) {
    const s = await Session.create({
      file: target(source),
      exportName: "factors",
      ledgerDir: tmp(),
      replayOnV8: false,
      refine: false,
      concretize: false,
      optimistic: false,
      quickTimeoutMs: 2,
      mediumTimeoutMs: 4,
      solverTimeoutMs: 8,
      ...extra,
    });
    /** at each deferral: the budget that gave up, and the items given up on so far */
    const deferrals: [string, number][] = [];
    const inc = metrics.deferred.inc.bind(metrics.deferred);
    metrics.deferred.inc = ((labels: { budget: string }) => {
      deferrals.push([labels.budget, s.frontier({ status: "unknown" }).length]);
      inc(labels as Parameters<typeof inc>[0]);
    }) as typeof metrics.deferred.inc;
    try {
      const rep = await s.explore({ maxRuns: 100, hardPass });
      return { rep, deferrals };
    } finally {
      metrics.deferred.inc = inc;
      await s.close();
    }
  }

  it("tries the full budget only after every medium retry, and never calls it infeasible", async () => {
    const { rep, deferrals } = await run({});
    const hard = rep.solver.deferred;
    expect(hard).toBeGreaterThanOrEqual(2);
    expect(rep.solver.deferredAgain).toBe(hard);
    // no item is given up on while another still waits for its medium retry
    expect(deferrals.filter(([budget]) => budget === "medium")).toEqual(Array(hard).fill(["medium", 0]));
    expect(rep.frontier.unknown).toBe(hard);
    expect(rep.frontier.deferred).toBe(0);
    expect(rep.frontier.infeasible).toBe(0);
  });

  it("retries with the full budget at once without a medium budget", async () => {
    const { rep } = await run({ mediumTimeoutMs: 0 });
    expect(rep.solver.deferred).toBeGreaterThanOrEqual(2);
    expect(rep.solver.deferredAgain).toBe(0);
    expect(rep.frontier.unknown).toBe(rep.solver.deferred);
    expect(rep.frontier.deferred).toBe(0);
  });

  it("leaves items deferred without a second pass", async () => {
    const { rep } = await run({}, false);
    expect(rep.solver.deferredAgain).toBe(0);
    expect(rep.frontier.deferred).toBe(rep.solver.deferred);
  });
});

describe("strings of any length", () => {
  async function explore(body: string, extra: Partial<SessionOptions> = {}) {
    const file = target(`export function f(s: string) { ${body} }`);
    const s = await Session.create({ file, exportName: "f", ledgerDir: tmp(), replayOnV8: false, ...extra });
    try {
      return await s.explore({ maxRuns: 40 });
    } finally {
      await s.close();
    }
  }

  // refinement answers some of these by itself: with and without it
  for (const refine of [true, false]) {
    const how = refine ? "" : " without refinement";
    it(`reaches branches that need long strings${how}`, async () => {
      for (const condition of [
        `s.length > 30 && s.length < 40 && s.indexOf("k=") > 25`,
        `s.length > 60 && s.indexOf("#") === 55`,
        `s.indexOf("!") > 320`,
      ]) {
        const rep = await explore(`if (${condition}) return 1; return 0;`, { refine });
        expect(`${condition}: ${rep.coverage.sidesCovered}/${rep.coverage.sidesTotal}`).toBe(
          `${condition}: ${rep.coverage.sidesTotal}/${rep.coverage.sidesTotal}`,
        );
      }
    }, 60_000);

    it(`calls infeasible what no length satisfies${how}`, async () => {
      const rep = await explore(`if (s.indexOf("x") >= 0) { if (!s.includes("x")) return 1; } return 0;`, { refine });
      expect(rep.frontier.infeasible).toBe(1);
      expect(rep.frontier.unknown).toBe(0);
    });
  }

  it("calls unknown what is unsat within the bounds only, as far as anything shows", async () => {
    // the solutions are b, bab, babab, ...: none has an even length, which no
    // bounded or open encoding shows and the string theory does not find
    const rep = await explore(`if (s + "ab" === "ba" + s) { if (s.length % 2 === 0) return 1; } return 0;`);
    expect(rep.frontier.infeasible).toBe(0);
    expect(rep.frontier.unknown).toBe(1);
  }, 60_000);
});
