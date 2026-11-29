// Replays logged solver queries (CONCOLIC_SMT_LOG files, or the corpus in
// packages/core/test/fixtures/queries) through the string theory and through
// the bit-vector encoding, and reports time per outcome and disagreements:
//   - a bit-vector model that does not satisfy the original query
//   - bit-vector unsat where the string theory finds a model
//
//   node scripts/bench-queries.ts <log>... [--timeout MS] [--limit N] [--json out.json]
//     [--bv-solver z3|yices|stp|kissat|portfolio]   who solves the encoding (default z3)
import { readFileSync, writeFileSync } from "node:fs";
import { BvUnsupported, checkBv, encodeBv } from "../packages/core/src/bvenc.ts";
import { KissatSolver } from "../packages/core/src/kissat.ts";
import { createBvSolver, Solver, type SmtSolver, type SolveResult, type SolverKind } from "../packages/core/src/solver.ts";
import { strLit } from "../packages/core/src/sym.ts";

export interface LoggedQuery {
  /** declare-const and define-fun lines */
  decls: string[];
  /** assertions per layer, unnamed */
  layers: string[][];
  vars: string[];
}

/** the queries in a log, deduplicated */
export function parseLog(text: string): LoggedQuery[] {
  const out = new Map<string, LoggedQuery>();
  for (const block of text.split(/^; ---- /m)) {
    const lines = block.split("\n");
    const decls: string[] = [];
    const layers: string[][] = [];
    let vars: string[] = [];
    for (const line of lines) {
      if (line.startsWith("(declare-const") || line.startsWith("(define-fun")) decls.push(line);
      else if (line === "(push 1)") layers.push([]);
      else if (line.startsWith("(assert ")) {
        const m = /^\(assert \(! (.*) :named \|\$c\d+\|\)\)$/.exec(line);
        layers[layers.length - 1]?.push(m ? m[1]! : line.slice(8, -1));
      } else if (line.startsWith("(get-value (")) vars = line.slice(12, -2).match(/\|[^|]*\||[^\s()]+/g) ?? [];
    }
    if (!layers.length || line0IsBv(lines)) continue;
    const q = { decls, layers, vars };
    out.set(JSON.stringify(q), q);
  }
  return [...out.values()];
}

/** queries that were already sent as bit-vectors */
function line0IsBv(lines: string[]): boolean {
  return lines.some((l) => l === "(set-logic QF_BV)");
}

function literal(v: unknown): string {
  if (typeof v === "string") return strLit(v);
  if (typeof v === "boolean") return String(v);
  const n = Number(v);
  return n < 0 ? `(- ${-n})` : String(n);
}

export interface Comparison {
  strings: SolveResult["status"] | "error";
  bv: SolveResult["status"] | "unsupported" | "error";
  unsupported?: string;
  stringsMs: number;
  bvMs: number;
  /** set when the two disagree in a way that means a bug */
  problem?: string;
}

/** first layer only: that is the query whose answer matters most */
export async function compare(
  q: LoggedQuery,
  z3: Solver,
  bvSolver: SmtSolver,
  timeoutMs: number,
  bvTimeoutMs = timeoutMs,
): Promise<Comparison> {
  const layer = q.layers[0]!;
  let t = performance.now();
  let strings: Comparison["strings"];
  try {
    strings = (await z3.check(q.decls, layer, q.vars, { timeoutMs, cores: false })).status;
  } catch {
    strings = "error";
  }
  const stringsMs = performance.now() - t;
  t = performance.now();
  let bv: Comparison["bv"];
  let unsupported: string | undefined;
  let res: SolveResult | undefined;
  try {
    encodeBv(q.decls, [layer], q.vars);
    res = (await checkBv(bvSolver, q.decls, [layer], q.vars, { timeoutMs: bvTimeoutMs, cores: false }))[0]!;
    bv = res.status;
  } catch (e) {
    if (e instanceof BvUnsupported) {
      bv = "unsupported";
      unsupported = e.message;
    } else {
      bv = "error";
      unsupported = String((e as Error).message).slice(0, 200);
    }
  }
  const bvMs = performance.now() - t;
  let problem: string | undefined;
  if (bv === "error") problem = `bv error: ${unsupported}`;
  if (res?.status === "sat") {
    // the model must satisfy the original query
    const pins = [...res.model].map(([k, v]) => `(= ${k} ${literal(v)})`);
    const check = await z3.check(q.decls, [...layer, ...pins], [], { timeoutMs: 10_000, cores: false }).catch(() => undefined);
    if (check?.status === "unsat") problem = `bv model fails the query: ${pins.join(" ")}`;
  }
  if (bv === "unsat" && strings === "sat") problem = "bv unsat, strings sat";
  return { strings, bv, unsupported, stringsMs, bvMs, problem };
}

async function main() {
  const args = process.argv.slice(2);
  const opt = (n: string) => {
    const i = args.indexOf(n);
    return i >= 0 ? args.splice(i, 2)[1] : undefined;
  };
  const timeoutMs = Number(opt("--timeout") ?? 1000);
  const limit = Number(opt("--limit") ?? Infinity);
  const jsonOut = opt("--json");
  const bvKind = (opt("--bv-solver") ?? "z3") as SolverKind | "portfolio";
  const rows: (Comparison & { i: number; size: number })[] = [];
  const queries = args.flatMap((f) => parseLog(readFileSync(f, "utf8"))).slice(0, limit);
  const z3 = new Solver({ kind: "z3", timeoutMs });
  const bvSolver =
    bvKind === "portfolio"
      ? createBvSolver({ timeoutMs })
      : bvKind === "kissat"
        ? new KissatSolver({ timeoutMs })
        : new Solver({ kind: bvKind, timeoutMs });
  const tally = new Map<string, { n: number; stringsMs: number; bvMs: number }>();
  const reasons = new Map<string, number>();
  const problems: string[] = [];
  let i = 0;
  for (const q of queries) {
    const c = await compare(q, z3, bvSolver, timeoutMs);
    const k = `${c.strings} → ${c.bv}`;
    const e = tally.get(k) ?? { n: 0, stringsMs: 0, bvMs: 0 };
    e.n++;
    e.stringsMs += c.stringsMs;
    e.bvMs += c.bvMs;
    tally.set(k, e);
    if (c.unsupported && c.bv === "unsupported") {
      const r = c.unsupported.replace(/\|[^|]*\|/g, "|…|").slice(0, 60);
      reasons.set(r, (reasons.get(r) ?? 0) + 1);
    }
    if (c.problem) problems.push(`#${i}: ${c.problem}`);
    rows.push({ ...c, i, size: JSON.stringify(q).length });
    i++;
  }
  z3.close();
  bvSolver.close();
  console.log(`${queries.length} queries, timeout ${timeoutMs} ms, bit-vectors on ${bvKind}\n`);
  console.log("strings → bv".padEnd(28), "n".padStart(6), "strings ms".padStart(12), "bv ms".padStart(10));
  for (const [k, e] of [...tally].sort((a, b) => b[1].n - a[1].n)) {
    console.log(k.padEnd(28), String(e.n).padStart(6), e.stringsMs.toFixed(0).padStart(12), e.bvMs.toFixed(0).padStart(10));
  }
  if (reasons.size) {
    console.log("\nunsupported:");
    for (const [r, n] of [...reasons].sort((a, b) => b[1] - a[1])) console.log(String(n).padStart(6), r);
  }
  console.log(`\n${problems.length} disagreements`);
  for (const p of problems.slice(0, 20)) console.log("  " + p.slice(0, 300));
  if (jsonOut) writeFileSync(jsonOut, JSON.stringify(rows));
  if (problems.length) process.exitCode = 1;
}

if (import.meta.url === `file://${process.argv[1]}`) await main();
