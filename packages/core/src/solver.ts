// Minimal Z3 driver over SMT-LIB2 on stdin/stdout (`z3 -in`).
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";

export type SatResult = "sat" | "unsat" | "unknown";
export type ModelValue = number | boolean | string;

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

/** decodes an SMT-LIB string literal ("" escapes a quote, \u{X} a code unit) */
export function decodeStrLit(tok: string): string {
  const body = tok.slice(1, -1).replace(/""/g, '"');
  return body.replace(/\\u\{([0-9a-fA-F]{1,5})\}|\\u([0-9a-fA-F]{4})/g, (_m, a: string, b: string) => {
    const cp = parseInt(a ?? b, 16);
    return cp > 0xffff ? String.fromCodePoint(cp) : String.fromCharCode(cp);
  });
}

function evalValue(e: SExpr): ModelValue {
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

export class Solver {
  #proc: ChildProcessWithoutNullStreams;
  #buf = "";
  #waiters: { marker: string; resolve: (s: string) => void; reject: (e: Error) => void }[] = [];
  #dead: Error | undefined;
  #queue: Promise<unknown> = Promise.resolve();
  #seq = 0;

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
      const re = new RegExp(`(^|\\n)${w.marker}\\r?\\n`);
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
   * for `vars` (SMT names) when sat. Calls are serialized; each is one round
   * trip ending in an echo marker, so error output cannot desynchronize
   * later calls. Solver errors reject the promise.
   */
  async check(declarations: string[], assertions: string[], vars: string[]): Promise<SolveResult> {
    return (await this.checkLayers(declarations, [assertions], vars))[0]!;
  }

  /**
   * Incremental check in one round trip: each layer's assertions are added
   * on top of the previous ones and checked, so later layers reuse what Z3
   * learned for earlier ones. Returns one result per layer.
   */
  checkLayers(declarations: string[], layers: string[][], vars: string[]): Promise<SolveResult[]> {
    const run = async (): Promise<SolveResult[]> => {
      const t0 = performance.now();
      const marker = `@@done${++this.#seq}`;
      const cmds = ["(push 1)", ...declarations];
      for (const layer of layers) {
        cmds.push("(push 1)", ...layer.map((a) => `(assert ${a})`), "(check-sat)");
        if (vars.length) cmds.push(`(get-value (${vars.join(" ")}))`);
      }
      for (let i = 0; i <= layers.length; i++) cmds.push("(pop 1)");
      cmds.push(`(echo "${marker}")`);
      this.#send(cmds.join("\n"));
      const out = parseSExprs(await this.#readUntil(marker));

      const results: SolveResult[] = [];
      let cur: SolveResult | undefined;
      const errors: string[] = [];
      for (const e of out) {
        if (typeof e === "string") {
          if (e === "sat" || e === "unsat" || e === "unknown") {
            cur = { status: e, model: new Map(), ms: 0 };
            results.push(cur);
          }
          continue;
        }
        if (e[0] === "error") {
          const msg = String(e[1] ?? "");
          // get-value after unsat/unknown always errors; only other errors matter
          if (!(cur && cur.status !== "sat" && /model is not available/.test(msg))) errors.push(msg);
          continue;
        }
        if (cur?.status === "sat") {
          for (const pair of e) {
            if (!Array.isArray(pair) || pair.length !== 2) continue;
            cur.model.set(String(pair[0]), evalValue(pair[1]!));
          }
        }
      }
      if (errors.length || results.length !== layers.length) {
        throw new Error(`z3: ${errors.join("; ") || "missing check-sat results"}`);
      }
      const ms = performance.now() - t0;
      for (const r of results) r.ms = ms;
      return results;
    };
    const p = this.#queue.then(run, run);
    this.#queue = p.catch(() => undefined);
    return p;
  }

  close(): void {
    if (!this.#dead) this.#proc.stdin.end("(exit)\n");
  }
}
