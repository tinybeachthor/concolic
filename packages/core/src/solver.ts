// SMT-LIB2 solver processes on stdin/stdout (Z3, cvc5, Yices2, STP) and a
// portfolio racing them, which Kissat (kissat.ts) can join on bit-vector
// queries.
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { appendFileSync } from "node:fs";
import { kissatAvailable, KissatSolver } from "./kissat.ts";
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
  solver?: SolverKind | `${SolverKind}-bv`;
  /** unsat only, with unsatCores: assertions (as sent) that are unsat together */
  core?: string[];
}

export interface SolverOptions {
  kind?: SmtKind;
  /** name assertions and report unsat cores */
  unsatCores?: boolean;
  z3Path?: string;
  cvc5Path?: string;
  yicesPath?: string;
  stpPath?: string;
  kissatPath?: string;
  /**
   * Per check-sat budget, as milliseconds on an unloaded machine. Z3 and cvc5
   * enforce it as a deterministic resource limit (Z3 rlimit, cvc5
   * rlimit-per) so their outcome does not depend on load; a wall-clock
   * watchdog at several times this catches solvers that stop counting. Yices
   * and STP have no per-query limit: the watchdog alone bounds them. Kissat
   * takes a conflict limit, with the same watchdog as Z3.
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

// ---- solver kinds ----------------------------------------------------------

/** solvers that read SMT-LIB */
export type SmtKind = "z3" | "cvc5" | "yices" | "stp";
export type SolverKind = SmtKind | "kissat";

/** syntax the translator emits that only Z3 accepts (cvc5 would stop parsing) */
const Z3_ONLY = /\b(?:seq\.map|bv2int|char\.(?:<=|to_bv|from_bv))\b|\(_ Char /;

/** resource units per millisecond of solving, measured on string queries */
const Z3_RLIMIT_PER_MS = 2000;
/** the same for QF_BV queries (bit-blasting and SAT), measured on encoded string queries */
const Z3_BV_RLIMIT_PER_MS = 4000;
const CVC5_RLIMIT_PER_MS = 220;

/** beyond Yices: strings, sequences and conversions between Int and bit-vectors */
const NOT_YICES = /\b(?:String|RegLan|Seq|Char)\b|\b(?:str|re|seq|char)\.|\b(?:int2bv|bv2nat|bv2int|ubv_to_int|sbv_to_int)\b/;
/** beyond STP, which has booleans and bit-vectors only: also every number */
const NOT_STP = /\b(?:Int|Real|div|mod|abs|to_real|to_int|is_int)\b|\((?:\+|-|\*|\/|<|>|<=|>=)[\s)]/;

/** the query without quoted symbols and string literals: what is left are operators and sorts */
const syntaxOf = (text: string) => text.replace(/\|[^|]*\||"(?:[^"]|"")*"/g, " ");

/** booleans and bit-vectors only: all that STP and Kissat take */
export function bitVectorsOnly(text: string): boolean {
  const s = syntaxOf(text);
  return !Z3_ONLY.test(s) && !NOT_YICES.test(s) && !NOT_STP.test(s);
}

/** what differs between the solvers */
interface SolverSpec {
  path(o: SolverOptions): string;
  args: string[];
  /** options set after each (reset): every query states its own */
  prelude(t: number | undefined, cores: boolean, logic: string | undefined): string[];
  /** whether it can handle a query containing `text` */
  accepts(text: string): boolean;
  /** supports named assertions and (get-unsat-core) */
  cores: boolean;
  /** wall-clock bound on one check with budget `t` ms */
  watchdogMs(t: number): number;
  /** errors that mean "not a query for this solver" rather than a bug */
  declines?: RegExp;
}

/** past the resource limit: the solver stopped counting */
const stuckMs = (t: number) => t * 10 + 2000;
/** the only bound there is, so close to the budget, with room for a loaded machine */
const budgetMs = (t: number) => t * 3 + 200;

const SPECS: Record<SmtKind, SolverSpec> = {
  z3: {
    path: (o) => o.z3Path ?? "z3",
    args: ["-in", "-smt2"],
    prelude: (t, cores, logic) => [
      `(set-option :print-success false)`,
      `(set-option :produce-models true)`,
      `(set-option :produce-unsat-cores ${cores})`,
      `(set-option :rlimit ${t ? t * (logic === "QF_BV" ? Z3_BV_RLIMIT_PER_MS : Z3_RLIMIT_PER_MS) : 0})`,
      ...(logic ? [`(set-logic ${logic})`] : []),
    ],
    accepts: () => true,
    cores: true,
    watchdogMs: stuckMs,
  },
  cvc5: {
    path: (o) => o.cvc5Path ?? "cvc5",
    args: ["--lang=smt2", "--incremental", "--strings-exp", "--produce-models"],
    prelude: (t, cores, logic) => [
      `(set-option :produce-unsat-cores ${cores})`,
      `(set-option :rlimit-per ${t ? t * CVC5_RLIMIT_PER_MS : 0})`,
      `(set-logic ${logic ?? "ALL"})`,
    ],
    accepts: (text) => !Z3_ONLY.test(text),
    cores: true,
    watchdogMs: stuckMs,
  },
  // booleans, linear integer and real arithmetic, bit-vectors; non-linear
  // arithmetic only in builds with MCSAT, otherwise it says so
  yices: {
    path: (o) => o.yicesPath ?? "yices-smt2",
    args: ["--incremental"],
    prelude: (_t, cores, logic) => [
      `(set-option :print-success false)`,
      `(set-option :produce-models true)`,
      `(set-option :produce-unsat-cores ${cores})`,
      `(set-logic ${logic ?? "ALL"})`,
    ],
    accepts: (text) => {
      const s = syntaxOf(text);
      return !Z3_ONLY.test(s) && !NOT_YICES.test(s);
    },
    cores: true,
    watchdogMs: budgetMs,
    declines: /non-linear|not supported/i,
  },
  stp: {
    path: (o) => o.stpPath ?? "stp",
    args: ["--SMTLIB2"],
    // knows no other logic
    prelude: () => [`(set-option :produce-models true)`, `(set-logic QF_BV)`],
    accepts: bitVectorsOnly,
    cores: false,
    watchdogMs: budgetMs,
  },
};

// ---- solver process --------------------------------------------------------

/** a query was cancelled because another solver answered first */
export class SolverAborted extends Error {}

/** the solver found out that it cannot handle the query (see accepts) */
export class SolverUnsupported extends Error {}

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

/** a solver that can take part in a portfolio race */
export interface PortfolioMember extends SmtSolver {
  readonly kind: SolverKind;
  /** whether this solver can handle a query containing `text` */
  accepts(text: string): boolean;
  /** cancels the running query (it rejects with SolverAborted) */
  abort(): void;
}

export class Solver implements PortfolioMember {
  readonly kind: SmtKind;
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

  #start(): void {
    const spec = SPECS[this.kind];
    const proc = spawn(spec.path(this.#opts), spec.args, { stdio: "pipe" });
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
    // "close", not "exit": by then its last words have been read
    proc.on("close", (code) => {
      if (proc !== this.#proc) return;
      // Yices and STP exit on some errors, after printing them
      const said = /\(error "((?:[^"]|"")*)"\)/.exec(this.#buf)?.[1];
      this.#dead = this.#fault(said ?? `exited with code ${code}`);
      for (const w of this.#waiters) w.reject(this.#dead);
      this.#waiters = [];
    });
    proc.on("error", (e) => {
      if (proc === this.#proc) this.#dead = e;
    });
  }

  /** whether this solver can handle a query containing `text` */
  accepts(text: string): boolean {
    return SPECS[this.kind].accepts(text);
  }

  #fault(msg: string): Error {
    const E = SPECS[this.kind].declines?.test(msg) ? SolverUnsupported : Error;
    return new E(`${this.kind}: ${msg}`);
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
      const spec = SPECS[this.kind];
      const cores = spec.cores && (opts.cores ?? !!this.#opts.unsatCores);
      // A fresh context per query: Z3's string solver keeps state across
      // push/pop that makes later, unrelated queries much slower.
      let cmds = ["(reset)", ...spec.prelude(t, cores, opts.logic), ...declarations];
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
        // Past a wall-clock bound the process is restarted and the layer
        // counts as unknown: solvers do not always honor their limit (e.g.
        // while preprocessing), and some have none.
        let hung = false;
        const watchdog = t
          ? setTimeout(() => {
              hung = true;
              this.abort();
            }, spec.watchdogMs(t))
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
            observe(e instanceof SolverAborted ? "aborted" : e instanceof SolverUnsupported ? "unsupported" : "error");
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
    if (errors.length || !cur) throw this.#fault(errors.join("; ") || "missing check-sat result");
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
 * cost one solver. Solvers skip queries they cannot handle. String
 * constraints are where Z3 and cvc5 differ most: each settles queries the
 * other gives up on. Yices, STP and Kissat join on what they cover (STP and
 * Kissat: bit-vectors).
 */
export class SolverPortfolio implements SmtSolver {
  readonly solvers: PortfolioMember[];
  readonly hedgeMs: number;
  /** after one solver gives up, how long the others may still run */
  readonly graceMs: number;
  /** decisive answers per solver */
  readonly wins: Record<string, number> = {};
  #queue: Promise<unknown> = Promise.resolve();

  constructor(solvers: PortfolioMember[], hedgeMs = 50, graceMs = 1000) {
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
      const started: PortfolioMember[] = [];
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
      const start = (s: PortfolioMember) => {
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
            if (!(e instanceof SolverAborted || e instanceof SolverUnsupported)) errors.push(e);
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

/** whether each binary runs, probed once */
const installed = new Map<string, boolean>();

function available(kind: SolverKind, opts: SolverOptions): boolean {
  if (kind === "z3") return true; // required
  if (kind === "kissat") return kissatAvailable(opts.kissatPath);
  const path = SPECS[kind].path(opts);
  let ok = installed.get(path);
  if (ok === undefined) installed.set(path, (ok = spawnSync(path, ["--version"], { stdio: "ignore" }).status === 0));
  return ok;
}

/** used only when CONCOLIC_SOLVERS names them */
const OPT_IN: readonly SolverKind[] = ["kissat"];

const member = (kind: SolverKind, opts: SolverOptions): Solver | KissatSolver =>
  kind === "kissat" ? new KissatSolver(opts) : new Solver({ ...opts, kind });

/**
 * The installed candidates, in the order CONCOLIC_SOLVERS names them (by
 * default all but the opt-in ones, in the order given): the first starts each
 * query, the others join when it takes long. Unless one of `general` (those
 * that handle every query of this sort) is among them, Z3 goes first.
 */
function portfolio(opts: SolverOptions, candidates: readonly SolverKind[], general: readonly SolverKind[]): SmtSolver {
  const want = process.env.CONCOLIC_SOLVERS?.split(",").map((x) => x.trim()) ?? candidates.filter((k) => !OPT_IN.includes(k));
  const kinds = [...new Set(want)].filter((k): k is SolverKind => candidates.includes(k as SolverKind) && available(k as SolverKind, opts));
  if (!kinds.some((k) => general.includes(k))) kinds.unshift("z3");
  if (kinds.length === 1) return member(kinds[0]!, opts);
  return new SolverPortfolio(
    kinds.map((kind) => member(kind, opts)),
    50,
    opts.timeoutMs ?? 1000,
  );
}

/**
 * The solver a session uses for queries in their original theories (strings,
 * numbers): Z3, raced against cvc5, Yices and STP when installed, each on the
 * queries it covers. CONCOLIC_SOLVERS (e.g. "z3" or "z3,yices") overrides the
 * choice, and is the only way to add Kissat.
 */
export function createSolver(opts: SolverOptions = {}): SmtSolver {
  return portfolio(opts, ["z3", "cvc5", "yices", "stp", "kissat"], ["z3", "cvc5"]);
}

/**
 * The solver for bit-vector encoded queries (bvenc.ts): Yices, Z3 and STP, as
 * installed, and Kissat when named. Yices goes first: on the logged corpus it
 * is several times faster than Z3 and STP. cvc5 is left to the string theory.
 */
export function createBvSolver(opts: SolverOptions = {}): SmtSolver {
  const kinds = ["yices", "z3", "stp", "kissat"] as const;
  return portfolio(opts, kinds, kinds);
}
