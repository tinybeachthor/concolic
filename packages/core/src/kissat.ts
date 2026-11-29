// Kissat on bit-vector queries: bit-blasted to CNF (bitblast.ts) and solved
// by one `kissat` process per check, DIMACS on stdin.
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { appendFileSync } from "node:fs";
import { BitBlaster, BitblastUnsupported } from "./bitblast.ts";
import { metrics } from "./metrics.ts";
import {
  bitVectorsOnly,
  SolverAborted,
  SolverUnsupported,
  type CheckOptions,
  type PortfolioMember,
  type SolveResult,
  type SolverOptions,
} from "./solver.ts";

/** conflicts per millisecond of solving, measured on multiplier circuits (25-80) */
const KISSAT_CONFLICTS_PER_MS = 50;

const available = new Map<string, boolean>();

export function kissatAvailable(path = "kissat"): boolean {
  let a = available.get(path);
  if (a === undefined) {
    a = spawnSync(path, ["--version"], { stdio: "ignore" }).status === 0;
    available.set(path, a);
  }
  return a;
}

/** one checkLayers call, so abort() can cancel it at any stage */
interface Job {
  aborted: boolean;
  proc?: ChildProcessWithoutNullStreams;
}

/** Answers bit-vector queries only, and reports no unsat cores. */
export class KissatSolver implements PortfolioMember {
  readonly kind = "kissat";
  /** checks cut off by the watchdog */
  hangs = 0;
  #opts: SolverOptions;
  /** calls not yet finished */
  #jobs = new Set<Job>();
  #queue: Promise<unknown> = Promise.resolve();
  #closed = false;
  #seq = 0;

  constructor(opts: SolverOptions = {}) {
    this.#opts = opts;
  }

  /** whether `text` looks like a bit-vector query */
  accepts(text: string): boolean {
    return bitVectorsOnly(text);
  }

  /** cancels the running query: it rejects with SolverAborted */
  abort(): void {
    for (const j of this.#jobs) {
      j.aborted = true;
      j.proc?.kill("SIGKILL");
    }
  }

  async check(declarations: string[], assertions: string[], vars: string[], opts?: CheckOptions): Promise<SolveResult> {
    return (await this.checkLayers(declarations, [assertions], vars, opts))[0]!;
  }

  /**
   * Like Solver.checkLayers, but each layer is solved from scratch (the CNF of
   * all layers so far). `cores`, `logic` and `incremental` do not apply.
   */
  checkLayers(declarations: string[], layers: string[][], vars: string[], opts: CheckOptions = {}): Promise<SolveResult[]> {
    const job: Job = { aborted: false };
    this.#jobs.add(job);
    const live = () => {
      if (job.aborted || this.#closed) throw new SolverAborted("kissat query cancelled");
    };
    const run = async (): Promise<SolveResult[]> => {
      const t0 = performance.now();
      const results: SolveResult[] = [];
      const sizes: string[] = [];
      const t = opts.budgets?.[this.kind] ?? opts.timeoutMs ?? this.#opts.timeoutMs;
      const seq = ++this.#seq;
      const blaster = new BitBlaster();
      const asserted: number[] = [];
      try {
        for (const [i, layer] of layers.entries()) {
          // bit-blasting blocks the event loop: first let another solver's
          // answer arrive, which cancels this query
          await new Promise((r) => setImmediate(r));
          live();
          const tl = performance.now();
          const observe = (outcome: string) =>
            metrics.querySeconds.observe({ solver: this.kind, outcome }, (performance.now() - tl) / 1000);
          let r: SolveResult;
          try {
            if (i === 0) for (const d of declarations) blaster.command(d);
            for (const a of layer) asserted.push(blaster.assertion(a));
            const cnf = blaster.dimacs(asserted);
            sizes.push(`${cnf.vars} vars ${cnf.clauses} clauses`);
            r = await this.#solve(job, cnf.text, t, (model) => {
              const out: SolveResult["model"] = new Map();
              for (const v of vars) {
                const name = v.startsWith("|") ? v : `|${v}|`;
                const x = blaster.value(name, model) ?? blaster.value(v, model);
                if (x !== undefined) out.set(name, x);
              }
              return out;
            });
            live();
            observe(r.status);
          } catch (e) {
            // an operator the bit-blaster lacks: for another solver
            const err = e instanceof BitblastUnsupported ? new SolverUnsupported(`kissat: ${e.message}`) : e;
            observe(err instanceof SolverAborted ? "aborted" : err instanceof SolverUnsupported ? "unsupported" : "error");
            throw err;
          }
          results.push(r);
          if (r.status !== "sat") break;
        }
      } finally {
        this.#jobs.delete(job);
      }
      const ms = performance.now() - t0;
      for (const r of results) r.ms = ms;
      const log = process.env.CONCOLIC_SMT_LOG;
      if (log) {
        const body = layers.slice(0, results.length).flatMap((l) => ["(push 1)", ...l.map((a) => `(assert ${a})`), "(check-sat)"]);
        appendFileSync(
          log,
          `; ---- query kissat#${seq}: ${ms.toFixed(1)} ms → ${results.map((r) => r.status).join(",")} (${sizes.join(", ")})\n` +
            `${["(set-logic QF_BV)", ...declarations, ...body].join("\n")}\n`,
        );
      }
      return results;
    };
    const p = this.#queue.then(run, run);
    this.#queue = p.catch(() => undefined);
    return p;
  }

  /** runs kissat on one CNF; `model` reads the wanted values from an assignment */
  #solve(
    job: Job,
    cnf: string,
    timeoutMs: number | undefined,
    model: (assigned: (v: number) => boolean) => SolveResult["model"],
  ): Promise<SolveResult> {
    // a conflict limit, so the outcome does not depend on machine load
    const args = ["-q", ...(timeoutMs ? [`--conflicts=${Math.ceil(timeoutMs * KISSAT_CONFLICTS_PER_MS)}`] : [])];
    return new Promise((resolve, reject) => {
      const proc = spawn(this.#opts.kissatPath ?? "kissat", args, { stdio: "pipe" });
      job.proc = proc;
      let out = "";
      let hung = false;
      // the limit does not cover preprocessing: a wall-clock bound as well
      const watchdog = timeoutMs
        ? setTimeout(() => {
            hung = true;
            proc.kill("SIGKILL");
          }, timeoutMs * 10 + 2000)
        : undefined;
      proc.stdout.setEncoding("utf8");
      proc.stdout.on("data", (d: string) => (out += d));
      proc.stderr.resume();
      proc.stdin.on("error", () => {}); // EPIPE after a kill or crash; reported via close
      proc.on("error", (e) => {
        clearTimeout(watchdog);
        reject(e);
      });
      proc.on("close", (code) => {
        clearTimeout(watchdog);
        job.proc = undefined;
        const result = (status: SolveResult["status"], m: SolveResult["model"] = new Map()) =>
          resolve({ status, model: m, ms: 0, solver: this.kind });
        if (job.aborted) return reject(new SolverAborted("kissat query cancelled"));
        if (hung) {
          this.hangs++;
          metrics.watchdogRestarts.inc({ solver: this.kind });
          return result("unknown");
        }
        // exit codes of the SAT competition; 0 means the limit was reached
        if (code === 20) return result("unsat");
        if (code === 0) return result("unknown");
        if (code !== 10) return reject(new Error(`kissat exited with code ${code}: ${out.slice(-300)}`));
        const positive = new Set<number>();
        for (const line of out.split("\n")) {
          if (!line.startsWith("v ")) continue;
          for (const tok of line.slice(2).split(" ")) {
            const l = Number(tok);
            if (l > 0) positive.add(l);
          }
        }
        result("sat", model((v) => positive.has(v)));
      });
      proc.stdin.end(cnf);
    });
  }

  close(): void {
    this.abort();
    this.#closed = true;
  }
}
