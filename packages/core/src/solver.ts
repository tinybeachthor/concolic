// Minimal Z3 driver over SMT-LIB2 on stdin/stdout (`z3 -in`).
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";

export type SatResult = "sat" | "unsat" | "unknown";
export type ModelValue = number | boolean;

export interface SolveResult {
  status: SatResult;
  /** values of the requested variables (sat only) */
  model: Map<string, ModelValue>;
  ms: number;
}

export interface SolverOptions {
  z3Path?: string;
  /** per check-sat timeout */
  timeoutMs?: number;
}

// ---- s-expression parsing --------------------------------------------------

type SExpr = string | SExpr[];

function parseSExprs(text: string): SExpr[] {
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

function evalValue(e: SExpr): ModelValue {
  if (typeof e === "string") {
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

export class Solver {
  #proc: ChildProcessWithoutNullStreams;
  #buf = "";
  #waiters: { want: "line" | "sexpr"; resolve: (s: string) => void; reject: (e: Error) => void }[] = [];
  #dead: Error | undefined;
  #queue: Promise<unknown> = Promise.resolve();

  constructor(opts: SolverOptions = {}) {
    this.#proc = spawn(opts.z3Path ?? "z3", ["-in", "-smt2"], { stdio: "pipe" });
    this.#proc.stdout.setEncoding("utf8");
    this.#proc.stdout.on("data", (d: string) => {
      this.#buf += d;
      this.#drain();
    });
    this.#proc.on("exit", (code) => {
      this.#dead = new Error(`z3 exited with code ${code}`);
      for (const w of this.#waiters) w.reject(this.#dead);
      this.#waiters = [];
    });
    this.#proc.on("error", (e) => {
      this.#dead = e;
    });
    this.#send(`(set-option :print-success false)`);
    this.#send(`(set-option :produce-models true)`);
    if (opts.timeoutMs) this.#send(`(set-option :timeout ${opts.timeoutMs})`);
  }

  #send(cmd: string): void {
    if (this.#dead) throw this.#dead;
    this.#proc.stdin.write(cmd + "\n");
  }

  #read(want: "line" | "sexpr"): Promise<string> {
    return new Promise((resolve, reject) => {
      this.#waiters.push({ want, resolve, reject });
      this.#drain();
    });
  }

  #drain(): void {
    while (this.#waiters.length) {
      const w = this.#waiters[0]!;
      this.#buf = this.#buf.replace(/^\s+/, "");
      if (w.want === "line") {
        const i = this.#buf.indexOf("\n");
        if (i < 0) return;
        const line = this.#buf.slice(0, i).trim();
        this.#buf = this.#buf.slice(i + 1);
        this.#waiters.shift();
        if (line.startsWith("(error")) w.reject(new Error(`z3: ${line}`));
        else w.resolve(line);
      } else {
        if (!this.#buf.startsWith("(")) {
          const i = this.#buf.indexOf("\n");
          if (i < 0) return;
          const line = this.#buf.slice(0, i);
          this.#buf = this.#buf.slice(i + 1);
          this.#waiters.shift();
          w.reject(new Error(`z3: unexpected ${line}`));
          continue;
        }
        // read lines until the parens balance
        let end = -1;
        let pos = 0;
        while (true) {
          const i = this.#buf.indexOf("\n", pos);
          if (i < 0) break;
          if (parenBalance(this.#buf.slice(0, i)) === 0) {
            end = i;
            break;
          }
          pos = i + 1;
        }
        if (end < 0) return;
        const expr = this.#buf.slice(0, end);
        this.#buf = this.#buf.slice(end + 1);
        this.#waiters.shift();
        if (expr.startsWith("(error")) w.reject(new Error(`z3: ${expr}`));
        else w.resolve(expr);
      }
    }
  }

  /**
   * Checks `declarations + assertions` in a fresh scope and returns values
   * for `vars` (SMT names) when sat. Calls are serialized.
   */
  check(declarations: string[], assertions: string[], vars: string[]): Promise<SolveResult> {
    const run = async (): Promise<SolveResult> => {
      const t0 = performance.now();
      this.#send("(push 1)");
      for (const d of declarations) this.#send(d);
      for (const a of assertions) this.#send(`(assert ${a})`);
      this.#send("(check-sat)");
      let status: SatResult;
      const model = new Map<string, ModelValue>();
      try {
        const line = await this.#read("line");
        status = line === "sat" || line === "unsat" ? line : "unknown";
        if (status === "sat" && vars.length) {
          this.#send(`(get-value (${vars.join(" ")}))`);
          const [pairs] = parseSExprs(await this.#read("sexpr"));
          for (const pair of (pairs ?? []) as SExpr[]) {
            const [name, value] = pair as SExpr[];
            model.set(String(name), evalValue(value!));
          }
        }
      } finally {
        this.#send("(pop 1)");
      }
      return { status, model, ms: performance.now() - t0 };
    };
    const p = this.#queue.then(run, run);
    this.#queue = p.catch(() => undefined);
    return p;
  }

  close(): void {
    if (!this.#dead) this.#proc.stdin.end("(exit)\n");
  }
}
