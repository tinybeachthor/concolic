// Minimal Z3 driver over SMT-LIB2 on stdin/stdout (`z3 -in`).
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { appendFileSync } from "node:fs";
import { metrics } from "./metrics.ts";

/** CONCOLIC_SMT_LOG=<file> appends every query with its time and results */
const SMT_LOG = process.env.CONCOLIC_SMT_LOG;

export type SatResult = "sat" | "unsat" | "unknown";
export type ModelValue = number | boolean | string;

export interface SolveResult {
  status: SatResult;
  /** values of the requested variables (sat only) */
  model: Map<string, ModelValue>;
  ms: number;
  /** the solver that produced it ("z3-bv": Z3 on the bit-vector encoding) */
  solver?: SolverKind | "z3-bv";
  /** unsat only, with unsatCores: assertions (as sent) that are unsat together */
  core?: string[];
}

export interface SolverOptions {
  kind?: SolverKind;
  /** name assertions and report unsat cores */
  unsatCores?: boolean;
  z3Path?: string;
  cvc5Path?: string;
  /**
   * Per check-sat budget, as milliseconds on an unloaded machine. Enforced
   * as a deterministic resource limit (Z3 rlimit, cvc5 rlimit-per) so the
   * outcome does not depend on load; a wall-clock watchdog at several times
   * this catches solvers that stop counting.
   */
  timeoutMs?: number;
}

// ---- s-expression parsing --------------------------------------------------

export type SExpr = string | SExpr[];

export function parseSExprs(text: string): SExpr[] {
  const out: SExpr[] = [];
  const stack: SExpr[][] = [];
  const re = /\s*(\(|\)|\|[^|]*\||"(?:[^"]|"")*"|[^\s()]+)/y;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    const tok = m[1]!;
    if (tok === "(") stack.push([]);
    else if (tok === ")") {
      const list = stack.pop();
      if (!list) throw new Error("unbalanced s-expression");
      if (stack.length) stack[stack.length - 1]!.push(list);
      else out.push(list);
    } else if (stack.length) stack[stack.length - 1]!.push(tok);
    else out.push(tok);
  }
  return out;
}

/** decodes an SMT-LIB string literal ("" escapes a quote, \u{X} a code unit) */
export function decodeStrLit(tok: string): string {
  const body = tok.slice(1, -1).replace(/""/g, '"');
  return body.replace(/\\u\{([0-9a-fA-F]{1,5})\}|\\u([0-9a-fA-F]{4})/g, (_m, a: string, b: string) => {
    const cp = parseInt(a ?? b, 16);
    return cp > 0xffff ? String.fromCodePoint(cp) : String.fromCharCode(cp);
  });
}

export function evalValue(e: SExpr): ModelValue {
  if (typeof e === "string") {
    if (e.startsWith('"')) return decodeStrLit(e);
    if (e === "true") return true;
    if (e === "false") return false;
    // bit-vectors are signed two's complement
    if (e.startsWith("#x")) return Number(BigInt.asIntN((e.length - 2) * 4, BigInt("0x" + e.slice(2))));
    if (e.startsWith("#b")) return Number(BigInt.asIntN(e.length - 2, BigInt("0b" + e.slice(2))));
    return Number(e);
  }
  const [f, ...args] = e;
  if (f === "-" && args.length === 1) return -(evalValue(args[0]!) as number);
  if (f === "/" && args.length === 2) return (evalValue(args[0]!) as number) / (evalValue(args[1]!) as number);
  // (_ bvN W)
  if (f === "_" && typeof args[0] === "string" && args[0].startsWith("bv") && args.length === 2) {
    return Number(BigInt.asIntN(Number(args[1]), BigInt(args[0].slice(2))));
  }
  throw new Error(`cannot read model value ${JSON.stringify(e)}`);
}

function parenBalance(s: string): number {
  let d = 0;
  let inBar = false;
  for (const ch of s) {
    if (ch === "|") inBar = !inBar;
    else if (!inBar && ch === "(") d++;
    else if (!inBar && ch === ")") d--;
  }
  return d;
}

// ---- solver process --------------------------------------------------------

export type SolverKind = "z3" | "cvc5";

/** syntax the translator emits that only Z3 accepts (cvc5 would stop parsing) */
const Z3_ONLY = /\b(?:seq\.map|bv2int|char\.(?:<=|to_bv|from_bv))\b|\(_ Char /;

/** resource units per millisecond of solving, measured on string queries */
const Z3_RLIMIT_PER_MS = 2000;
/** the same for QF_BV queries (bit-blasting and SAT), measured on encoded string queries */
const Z3_BV_RLIMIT_PER_MS = 4000;
const CVC5_RLIMIT_PER_MS = 220;

/** a query was cancelled because another solver answered first */
export class SolverAborted extends Error {}

/** per-query overrides of the solver's options */
export interface CheckOptions {
  /** budget for this query (default: the solver's timeoutMs) */
  timeoutMs?: number;
  /** budgets per kind of solver, instead of timeoutMs for the kinds listed */
  budgets?: Partial<Record<SolverKind, number>>;
  /** name assertions and read an unsat core (default: the solver's unsatCores) */
  cores?: boolean;
  /** SMT-LIB logic, e.g. QF_BV (default: none for Z3, ALL for cvc5) */
  logic?: string;
  /**
   * Check each layer in its own push scope (default true). A single layer
   * needs none, and without one Z3 can use its non-incremental tactics:
   * for bit-vectors, bit-blasting to SAT is often 100x faster.
   */
  incremental?: boolean;
}

export interface SmtSolver {
  check(declarations: string[], assertions: string[], vars: string[], opts?: CheckOptions): Promise<SolveResult>;
  checkLayers(declarations: string[], layers: string[][], vars: string[], opts?: CheckOptions): Promise<SolveResult[]>;
  close(): void;
}

export class Solver implements SmtSolver {
  readonly kind: SolverKind;
  /** checks cut off by the watchdog */
  hangs = 0;
  #opts: SolverOptions;
  #proc!: ChildProcessWithoutNullStreams;
  #buf = "";
  #waiters: { marker: string; resolve: (s: string) => void; reject: (e: Error) => void }[] = [];
  #dead: Error | undefined;
  #closed = false;
  #queue: Promise<unknown> = Promise.resolve();
  #seq = 0;

  constructor(opts: SolverOptions = {}) {
    this.#opts = opts;
    this.kind = opts.kind ?? "z3";
    this.#start();
  }

  /** options set after each (reset): every query states its own */
  #prelude(t: number | undefined, cores: boolean, logic: string | undefined): string[] {
    if (this.kind === "z3") {
      return [
        `(set-option :print-success false)`,
        `(set-option :produce-models true)`,
        `(set-option :produce-unsat-cores ${cores})`,
        `(set-option :rlimit ${t ? t * (logic === "QF_BV" ? Z3_BV_RLIMIT_PER_MS : Z3_RLIMIT_PER_MS) : 0})`,
        ...(logic ? [`(set-logic ${logic})`] : []),
      ];
    }
    return [
      `(set-option :produce-unsat-cores ${cores})`,
      `(set-option :rlimit-per ${t ? t * CVC5_RLIMIT_PER_MS : 0})`,
      `(set-logic ${logic ?? "ALL"})`,
    ];
  }

  #start(): void {
    const proc =
      this.kind === "z3"
        ? spawn(this.#opts.z3Path ?? "z3", ["-in", "-smt2"], { stdio: "pipe" })
        : spawn(
            this.#opts.cvc5Path ?? "cvc5",
            [
              "--lang=smt2",
              "--incremental",
              "--strings-exp",
              "--produce-models",
            ],
            { stdio: "pipe" },
          );
    this.#proc = proc;
    this.#dead = undefined;
    this.#buf = "";
    proc.stdout.setEncoding("utf8");
    proc.stdout.on("data", (d: string) => {
      if (proc !== this.#proc) return;
      this.#buf += d;
      this.#drain();
    });
    proc.stdin.on("error", () => {}); // EPIPE after a kill or crash; reported via exit
    proc.on("exit", (code) => {
      if (proc !== this.#proc) return;
      this.#dead = new Error(`${this.kind} exited with code ${code}`);
      for (const w of this.#waiters) w.reject(this.#dead);
      this.#waiters = [];
    });
    proc.on("error", (e) => {
      if (proc === this.#proc) this.#dead = e;
    });
  }

  /** whether this solver can parse a query containing `text` */
  accepts(text: string): boolean {
    return this.kind === "z3" || !Z3_ONLY.test(text);
  }

  /** cancels the running query (it rejects with SolverAborted) and restarts */
  abort(): void {
    if (this.#closed) return;
    const old = this.#proc;
    const waiters = this.#waiters;
    this.#waiters = [];
    this.#start();
    old.kill("SIGKILL");
    for (const w of waiters) w.reject(new SolverAborted(`${this.kind} query cancelled`));
  }

  #send(cmd: string): void {
    if (this.#dead) throw this.#dead;
    this.#proc.stdin.write(cmd + "\n");
  }

  /** output up to the line `marker` (sent with `(echo ...)`) */
  #readUntil(marker: string): Promise<string> {
    return new Promise((resolve, reject) => {
      if (this.#dead) return reject(this.#dead);
      this.#waiters.push({ marker, resolve, reject });
      this.#drain();
    });
  }

  #drain(): void {
    while (this.#waiters.length) {
      const w = this.#waiters[0]!;
      // z3 echoes the bare string, cvc5 with quotes
      const re = new RegExp(`(^|\\n)"?${w.marker}"?\\r?\\n`);
      const m = re.exec(this.#buf);
      if (!m) return;
      const chunk = this.#buf.slice(0, m.index);
      this.#buf = this.#buf.slice(m.index + m[0].length);
      this.#waiters.shift();
      w.resolve(chunk);
    }
  }

  /**
   * Checks `declarations + assertions` in a fresh scope and returns values
   * for `vars` (SMT names) when sat. Solver errors reject the promise.
   */
  async check(declarations: string[], assertions: string[], vars: string[], opts?: CheckOptions): Promise<SolveResult> {
    return (await this.checkLayers(declarations, [assertions], vars, opts))[0]!;
  }

  /**
   * Incremental check: each layer's assertions are added on top of the
   * previous ones and checked, so later layers reuse what the solver learned
   * for earlier ones. Stops at the first layer that is not sat (adding
   * constraints cannot make it sat, and an unknown would only time out
   * again). Returns one result per layer checked. Calls are serialized; each
   * layer is one round trip ending in an echo marker, so error output cannot
   * desynchronize later calls.
   */
  checkLayers(declarations: string[], layers: string[][], vars: string[], opts: CheckOptions = {}): Promise<SolveResult[]> {
    const run = async (): Promise<SolveResult[]> => {
      if (this.#dead && !this.#closed) this.#start(); // crashed earlier: start over
      const t0 = performance.now();
      const results: SolveResult[] = [];
      const log: string[] = [];
      const t = opts.budgets?.[this.kind] ?? opts.timeoutMs ?? this.#opts.timeoutMs;
      const cores = opts.cores ?? !!this.#opts.unsatCores;
      // A fresh context per query: Z3's string solver keeps state across
      // push/pop that makes later, unrelated queries much slower.
      let cmds = ["(reset)", ...this.#prelude(t, cores, opts.logic), ...declarations];
      const named: string[] = [];
      const scoped = opts.incremental !== false || layers.length > 1;
      for (const layer of layers) {
        const marker = `@@done${++this.#seq}`;
        if (scoped) cmds.push("(push 1)");
        for (const a of layer) {
          if (cores) cmds.push(`(assert (! ${a} :named |$c${named.push(a) - 1}|))`);
          else cmds.push(`(assert ${a})`);
        }
        cmds.push("(check-sat)");
        if (vars.length) cmds.push(`(get-value (${vars.join(" ")}))`);
        if (cores) cmds.push("(get-unsat-core)");
        cmds.push(`(echo "${marker}")`);
        this.#send(cmds.join("\n"));
        log.push(...cmds);
        cmds = [];
        // Solvers do not always honor their limit (e.g. while preprocessing):
        // past a wall-clock bound the process is restarted and the layer
        // counts as unknown.
        let hung = false;
        const watchdog = t
          ? setTimeout(() => {
              hung = true;
              this.abort();
            }, t * 10 + 2000)
          : undefined;
        let r: SolveResult;
        const tl = performance.now();
        const observe = (outcome: string) =>
          metrics.querySeconds.observe({ solver: this.kind, outcome }, (performance.now() - tl) / 1000);
        try {
          r = this.#parseCheck(parseSExprs(await this.#readUntil(marker)), cores ? named : undefined);
          observe(r.status);
        } catch (e) {
          if (!hung) {
            observe(e instanceof SolverAborted ? "aborted" : "error");
            throw e;
          }
          this.hangs++;
          metrics.watchdogRestarts.inc({ solver: this.kind });
          observe("unknown");
          r = { status: "unknown", model: new Map(), ms: 0 };
        } finally {
          clearTimeout(watchdog);
        }
        r.solver = this.kind;
        results.push(r);
        if (r.status !== "sat") break;
      }
      const ms = performance.now() - t0;
      for (const r of results) r.ms = ms;
      if (SMT_LOG) {
        appendFileSync(SMT_LOG, `; ---- query ${this.kind}#${this.#seq}: ${ms.toFixed(1)} ms → ${results.map((r) => r.status).join(",")}\n${log.join("\n")}\n`);
      }
      return results;
    };
    const p = this.#queue.then(run, run);
    this.#queue = p.catch(() => undefined);
    return p;
  }

  /** the result of one check-sat (+ get-value, + get-unsat-core with `named`) */
  #parseCheck(out: SExpr[], named?: string[]): SolveResult {
    let cur: SolveResult | undefined;
    const errors: string[] = [];
    for (const e of out) {
      if (typeof e === "string") {
        if (e === "sat" || e === "unsat" || e === "unknown") cur = { status: e, model: new Map(), ms: 0 };
        continue;
      }
      if (e[0] === "error") {
        // get-value after unsat/unknown and get-unsat-core after sat always
        // error; only other errors matter
        const msg = String(e[1] ?? "");
        if (!(cur && (cur.status !== "sat" || (named && /core/i.test(msg))))) errors.push(msg);
        continue;
      }
      if (named && cur?.status === "unsat") {
        // (get-unsat-core): the names of the assertions in the core
        const core: string[] = [];
        for (const x of e) {
          const m = typeof x === "string" ? /^\|?\$c(\d+)\|?$/.exec(x) : null;
          const a = m ? named[Number(m[1])] : undefined;
          if (a !== undefined) core.push(a);
        }
        cur.core = core;
        continue;
      }
      if (cur?.status === "sat") {
        for (const pair of e) {
          if (!Array.isArray(pair) || pair.length !== 2) continue;
          // cvc5 prints simple symbols without |...|
          const k = String(pair[0]);
          cur.model.set(k.startsWith("|") ? k : `|${k}|`, evalValue(pair[1]!));
        }
      }
    }
    if (errors.length || !cur) throw new Error(`${this.kind}: ${errors.join("; ") || "missing check-sat result"}`);
    return cur;
  }

  close(): void {
    this.#closed = true;
    if (!this.#dead) this.#proc.stdin.end("(exit)\n");
  }
}

/** settled: every layer sat, or one unsat (not timed out) */
function decisive(res: SolveResult[]): boolean {
  return res.length > 0 && res[res.length - 1]!.status !== "unknown";
}

/**
 * Runs each query on several solvers and takes the first decisive answer;
 * the others are cancelled (and restarted). The first solver starts at once,
 * the rest only if it has not answered within `hedgeMs`, so easy queries
 * cost one solver. Solvers skip queries they cannot parse. String
 * constraints are where Z3 and cvc5 differ most: each settles queries the
 * other gives up on.
 */
export class SolverPortfolio implements SmtSolver {
  readonly solvers: Solver[];
  readonly hedgeMs: number;
  /** after one solver gives up, how long the others may still run */
  readonly graceMs: number;
  /** decisive answers per solver */
  readonly wins: Record<string, number> = {};
  #queue: Promise<unknown> = Promise.resolve();

  constructor(solvers: Solver[], hedgeMs = 50, graceMs = 1000) {
    if (!solvers.length) throw new Error("empty solver portfolio");
    this.solvers = solvers;
    this.hedgeMs = hedgeMs;
    this.graceMs = graceMs;
  }

  async check(declarations: string[], assertions: string[], vars: string[], opts?: CheckOptions): Promise<SolveResult> {
    return (await this.checkLayers(declarations, [assertions], vars, opts))[0]!;
  }

  checkLayers(declarations: string[], layers: string[][], vars: string[], opts: CheckOptions = {}): Promise<SolveResult[]> {
    const run = () => this.#race(declarations, layers, vars, opts);
    const p = this.#queue.then(run, run);
    this.#queue = p.catch(() => undefined);
    return p;
  }

  #race(declarations: string[], layers: string[][], vars: string[], opts: CheckOptions): Promise<SolveResult[]> {
    const text = declarations.join("\n") + "\n" + layers.map((l) => l.join("\n")).join("\n");
    const usable = this.solvers.filter((s) => s.accepts(text));
    return new Promise((resolve, reject) => {
      const started: Solver[] = [];
      let finished = 0;
      let settled = false;
      let best: SolveResult[] | undefined;
      const errors: Error[] = [];
      let hedge: ReturnType<typeof setTimeout> | undefined;
      let grace: ReturnType<typeof setTimeout> | undefined;
      const done = () => {
        clearTimeout(hedge);
        clearTimeout(grace);
        settled = true;
      };
      const maybeEnd = () => {
        if (settled || finished < started.length) return;
        if (started.length < usable.length) return startRest(); // the first gave up early
        done();
        if (best) resolve(best);
        else reject(errors[0] ?? new Error("no solver accepted the query"));
      };
      const start = (s: Solver) => {
        started.push(s);
        s.checkLayers(declarations, layers, vars, opts).then(
          (res) => {
            if (settled) return;
            if (decisive(res)) {
              done();
              this.wins[s.kind] = (this.wins[s.kind] ?? 0) + 1;
              metrics.portfolioWins.inc({ solver: s.kind });
              for (const o of started) if (o !== s) o.abort();
              resolve(res);
            } else {
              if (!best || res.length > best.length) best = res;
              // one gave up: the others get a grace period (one more
              // budget, theirs if larger), not their whole watchdog
              const others = usable.filter((o) => o !== s).map((o) => opts.budgets?.[o.kind] ?? 0);
              grace ??= setTimeout(
                () => {
                  if (settled) return;
                  for (const o of started) if (o !== s) o.abort();
                },
                Math.max(opts.timeoutMs ?? this.graceMs, ...others),
              );
            }
          },
          (e: Error) => {
            if (!(e instanceof SolverAborted)) errors.push(e);
          },
        ).finally(() => {
          finished++;
          maybeEnd();
        });
      };
      const startRest = () => {
        clearTimeout(hedge);
        for (const s of usable) if (!started.includes(s) && !settled) start(s);
      };
      if (!usable.length) return reject(new Error("no solver accepted the query"));
      start(usable[0]!);
      if (usable.length > 1) hedge = setTimeout(startRest, this.hedgeMs);
    });
  }

  close(): void {
    for (const s of this.solvers) s.close();
  }
}

let cvc5Available: boolean | undefined;

/**
 * The solver a session uses: Z3, raced against cvc5 when it is installed.
 * CONCOLIC_SOLVERS (e.g. "z3" or "z3,cvc5") overrides the choice.
 */
export function createSolver(opts: SolverOptions = {}): SmtSolver {
  const want = (process.env.CONCOLIC_SOLVERS ?? "z3,cvc5").split(",").map((x) => x.trim()) as SolverKind[];
  const kinds = want.filter((k) => {
    if (k !== "cvc5") return k === "z3";
    cvc5Available ??= spawnSync(opts.cvc5Path ?? "cvc5", ["--version"], { stdio: "ignore" }).status === 0;
    return cvc5Available;
  });
  if (kinds.length <= 1) return new Solver({ ...opts, kind: kinds[0] ?? "z3" });
  return new SolverPortfolio(
    kinds.map((kind) => new Solver({ ...opts, kind })),
    50,
    opts.timeoutMs ?? 1000,
  );
}
