// Loops in a path: where they are, and that leaving them out only ever
// weakens a query.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { staticLoops } from "../../frontend/src/index.ts";
import { findLoops, loopEntries, loopsAt, Session, SmtTranslator, Solver, type LoopAt, type RunRecord } from "../src/index.ts";
import { random } from "./traces.ts";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const tmp = () => mkdtempSync(path.join(tmpdir(), "concolic-"));

describe("findLoops", () => {
  /** a path written as sites; "L:x" lies in loop L, "L!x" also leaves it */
  function find(path: string[], depth = path.length - 1) {
    const at = (i: number): LoopAt[] =>
      path[i]!.split(" ").flatMap((p) => {
        const m = /^([A-Z])([:!])/.exec(p);
        return m ? [{ loop: m[1]!, exits: m[2] === "!" }] : [];
      });
    const spans = findLoops(depth, at);
    return { spans, entries: [...loopEntries(spans)].sort((a, b) => a - b) };
  }

  it("spans a loop from its first entry to its exit", () => {
    const { spans, entries } = find(["pre", "L:c", "L:b", "L:c", "L:b", "L!c", "post", "target"]);
    expect(spans).toEqual([{ loop: "L", from: 1, to: 5 }]);
    expect(entries).toEqual([1, 2, 3, 4, 5]);
  });

  it("gives the loop the calls its body makes", () => {
    expect(find(["L:c", "helper", "L:b", "helper", "L:c", "post", "target"]).entries).toEqual([0, 1, 2, 3, 4]);
  });

  it("ends a loop at its exit, so that running it again is another span", () => {
    const { spans, entries } = find(["L:c", "L!c", "between", "L:c", "L!c", "target"]);
    expect(spans.map((s) => [s.from, s.to])).toEqual([[0, 1], [3, 4]]);
    expect(entries).toEqual([0, 1, 3, 4]);
  });

  it("takes in the whole current iteration of a loop the target is in", () => {
    expect(find(["pre", "L:c", "helper", "L:target"]).entries).toEqual([1, 2]);
    // not once the loop was left
    expect(find(["L!c", "helper", "L:target"]).entries).toEqual([0]);
  });

  it("keeps nested loops apart", () => {
    const { spans } = find(["O:c", "O: I:c", "O: I!c", "O:c", "O: I:c", "O: I!c", "O!c", "target"]);
    expect(spans.map((s) => [s.loop, s.from, s.to])).toEqual([["O", 0, 6], ["I", 1, 2], ["I", 4, 5]]);
  });
});

const KINDS = `export function kinds(s: string, xs: number[]): number {
  let k = 0;
  do {
    k = s.indexOf(";", k) + 1;
    if (k === 0) break;
    if (k < 2) continue;
  } while (k < s.length);
  for (const x of xs) if (x > 0) k++;
  for (let i = 0; i < s.length && s.charCodeAt(i) !== 120; i++) {
    for (let j = i; j < xs.length; j++) if (xs[j]! > j) k++;
  }
  return s === "never" ? 1 : 0;
}
`;

describe("loops of real traces", () => {
  const dir = tmp();
  const file = path.join(dir, "kinds.ts");
  writeFileSync(file, KINDS);

  it("lists every kind of loop, with the condition it has", () => {
    const loops = staticLoops(file);
    expect(loops.map((l) => [l.line, !!l.condition])).toEqual([[3, true], [8, false], [9, true], [10, true]]);
  });

  it("finds for, do-while with continue, for-of and nested loops in a run", async () => {
    const s = await Session.create({ file, exportName: "kinds", ledgerDir: dir, replayOnV8: false });
    try {
      const run = await s.runInput(["a;b;;c", [3, 0]]);
      const loops = staticLoops(file);
      const at = (i: number) => {
        const [site, taken] = run.decisions[i]!;
        const m = /:(\d+):(\d+)#\d+$/.exec(site)!;
        return loopsAt(loops, "kinds", Number(m[1]), Number(m[2]), taken);
      };
      const depth = run.decisions.length - 1;
      const spans = findLoops(depth, at);
      const count = (line: number) => spans.filter((x) => x.loop.startsWith(`kinds:${line}:`)).length;
      // one execution each of the outer loops
      expect([count(3), count(8), count(9)]).toEqual([1, 1, 1]);
      // the inner loop runs once per outer iteration (six characters)
      expect(count(10)).toBe(6);
      // only the target is left outside every loop
      expect(loopEntries(spans).size).toBe(depth);
    } finally {
      await s.close();
    }
  });
});

describe("leaving loops out, against Z3", () => {
  const solver = new Solver({ timeoutMs: 3000 });
  afterAll(() => solver.close());

  const SCAN = `export function scan(s: string, t: string, n: number): number {
  let k = 0;
  let found = 0;
  while (k < s.length) {
    const next = s.indexOf(";", k);
    if (next < 0) break;
    if (next === k) found += 2;
    k = next + 1;
  }
  let m = n;
  for (let i = 0; i < t.length; i++) {
    m = m + 3;
    if (t.charCodeAt(i) === 97) m = m - 1;
    if (m > 40) break;
  }
  let p = 0;
  do {
    p = t.indexOf("=", p) + 1;
    if (p === 0) break;
  } while (p < t.length);
  if (k === 5 || p > 3) return 1;
  if (m === 12 && found > 2) return 2;
  return k + p < s.length ? 3 : 0;
}
`;

  it("is unsat only if the whole query is", async () => {
    const dir = tmp();
    const file = path.join(dir, "scan.ts");
    writeFileSync(file, SCAN);
    const loops = staticLoops(file);
    const s = await Session.create({ file, exportName: "scan", ledgerDir: dir, replayOnV8: false });
    let dropped = 0;
    let unsat = 0;
    try {
      const r = random(7);
      const word = () => Array.from({ length: r.int(0, 7) }, () => r.pick(["a", ";", "=", "b"])).join("");
      for (let n = 0; n < 40; n++) {
        const run: RunRecord = await s.runInput([word(), word(), r.int(-5, 40)]);
        const sym = run.sym!;
        for (const depth of [r.int(1, sym.trace.length - 1), sym.trace.length - 1]) {
          const at = (i: number) => {
            const [site, taken] = run.decisions[i]!;
            const m = /:(\d+):(\d+)#\d+$/.exec(site)!;
            return loopsAt(loops, "scan", Number(m[1]), Number(m[2]), i < depth ? taken : !taken);
          };
          const looped = loopEntries(findLoops(depth, at));
          const tr = new SmtTranslator(sym);
          const path = sym.trace.slice(0, depth).map(([, , , node, taken]) => tr.branch(node, taken === 1));
          const [, , , node, taken] = sym.trace[depth]!;
          const target = tr.branch(node, taken !== 1)!;
          const full = [...path.flatMap((c) => c ?? []), target];
          const kept = [...path.flatMap((c, i) => (c === null || looped.has(i) ? [] : [c])), target];
          dropped += full.length - kept.length;

          /** is the conjunction satisfiable? */
          const check = async (constraints: string[]) => {
            const aux = tr.auxFor(constraints);
            const decls = [...tr.declarations().filter((d) => /^\(declare-const \|[^$]/.test(d)), ...aux.decls];
            return (await solver.check(decls, [...constraints, ...aux.defs], [])).status;
          };
          if ((await check(kept)) !== "unsat") continue;
          unsat++;
          expect(await check(full), `run ${n} depth ${depth}`).not.toBe("sat");
        }
      }
    } finally {
      await s.close();
    }
    expect(dropped).toBeGreaterThan(100);
    expect(unsat).toBeGreaterThan(0);
  }, 120_000);
});

describe("a session without the loops", () => {
  for (const [name, loopFree] of [["release", true], ["command", true], ["release", false]] as const) {
    it(`${loopFree ? "reaches" : "does not try for"} the side behind the loop in ${name}`, async () => {
      const s = await Session.create({
        file: path.join(root, "examples/loops.ts"),
        exportName: name,
        ledgerDir: tmp(),
        replayOnV8: false,
        resume: false,
        loopFree,
      });
      try {
        const rep = await s.explore({ maxRuns: 200, timeMs: 30_000 });
        if (loopFree) {
          expect(rep.solver.loopFree.reached).toBeGreaterThan(0);
          expect(s.findings().some((f) => f.message?.startsWith("planted"))).toBe(true);
        } else expect(rep.solver.loopFree.tried).toBe(0);
      } finally {
        await s.close();
      }
    });
  }
});
