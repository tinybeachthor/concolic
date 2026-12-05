// Client for the ccrun host. A Zygote is one ccrun process that has loaded a
// target bundle; every run() forks it, so runs are isolated and cheap.
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import type { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import type { SymTrace } from "./sym.ts";

export type RunStatus = "return" | "throw" | "timeout" | "hang" | "crash" | "error";

export interface RunError {
  name: string;
  message: string;
  stack?: string;
}

export interface RunResult {
  id: number;
  /** wall time in the host, fork to exit */
  ms: number;
  exit: { code?: number; signal?: number };
  status: RunStatus;
  value?: unknown;
  error?: RunError;
  /** a promise rejected and nothing handled it (the run ends as an uncaught throw) */
  unhandled?: boolean;
  logs: string[];
  /** symbolic trace; absent if the run produced none */
  sym?: SymTrace;
  /** suspended states this run left at symbolic branch depths */
  checkpoints: { state: number; depth: number }[];
  /** state this run was resumed from */
  resumed?: number;
  /** the zygote that ran it (owns its checkpoints) */
  zygote?: Zygote;
  /** facts reported by shims, e.g. env: [keys in first-read order] */
  notes?: Record<string, unknown[]>;
}

export interface ZygoteOptions {
  /** path to the ccrun binary; defaults to <repo>/build/ccrun */
  ccrunPath?: string;
  /** per-run memory limit for the JS heap */
  memMb?: number;
}

export interface RunOptions {
  timeoutMs?: number;
  /** symbolic branch depths at which to leave suspended states */
  checkpoints?: number[];
}

export const DEFAULT_CCRUN = fileURLToPath(new URL("../../../build/ccrun", import.meta.url));

/**
 * Calls `line` with each line of the host's output. Only "\n" ends one:
 * node:readline also splits at U+2028 and U+2029, which the host writes as
 * they are inside JSON strings, and a result cut in two never arrives.
 */
function eachLine(output: Readable, line: (s: string) => void): void {
  let parts: string[] = [];
  output.setEncoding("utf8");
  output.on("data", (chunk: string) => {
    let start = 0;
    for (let end = chunk.indexOf("\n"); end >= 0; end = chunk.indexOf("\n", start)) {
      parts.push(chunk.slice(start, end));
      line(parts.join(""));
      parts = [];
      start = end + 1;
    }
    if (start < chunk.length) parts.push(chunk.slice(start));
  });
}

interface Pending {
  resolve: (r: RunResult) => void;
  reject: (e: Error) => void;
}

export class Zygote {
  readonly pid: number;
  readonly setupMs: number;
  #proc: ChildProcessWithoutNullStreams;
  #pending = new Map<number, Pending>();
  #checkpoints = new Map<number, { state: number; depth: number }[]>();
  #nextId = 1;
  #closed: Error | undefined;

  private constructor(proc: ChildProcessWithoutNullStreams, pid: number, setupMs: number) {
    this.#proc = proc;
    this.pid = pid;
    this.setupMs = setupMs;
  }

  /** Spawns ccrun on a bundle and waits until the zygote is ready. */
  static start(bundlePath: string, opts: ZygoteOptions = {}): Promise<Zygote> {
    const args = [bundlePath];
    if (opts.memMb) args.push("--mem-mb", String(opts.memMb));
    const proc = spawn(opts.ccrunPath ?? DEFAULT_CCRUN, args, { stdio: "pipe" });
    let stderr = "";
    proc.stderr.on("data", (d) => (stderr += d));

    return new Promise((resolve, reject) => {
      let z: Zygote | undefined;
      proc.on("error", (e) => reject(e));
      proc.on("exit", (code, signal) => {
        const err = new Error(`ccrun exited (code ${code}, signal ${signal})${stderr ? ": " + stderr : ""}`);
        if (!z) reject(err);
        else z.#fail(err);
      });
      eachLine(proc.stdout, (line) => {
        let msg: any;
        try {
          msg = JSON.parse(line);
        } catch {
          return; // ignore non-protocol noise
        }
        if (!z) {
          if (msg.event === "ready") {
            z = new Zygote(proc, msg.pid, msg.setupMs);
            resolve(z);
          } else if (msg.event === "fatal") {
            reject(new Error(`ccrun: ${msg.error}`));
          }
          return;
        }
        z.#onMessage(msg);
      });
    });
  }

  get pendingCount(): number {
    return this.#pending.size;
  }

  /** Runs the target once with `input` (passed to the harness entry as JSON). */
  run(input: unknown, opts: RunOptions = {}): Promise<RunResult> {
    return this.#send("run", "", JSON.stringify(input), opts);
  }

  /**
   * Continues suspended state `state` with new values for the variables that
   * existed at its checkpoint (`vars`, by name) and the new full `input`.
   */
  resume(state: number, vars: Record<string, unknown>, input: unknown, opts: RunOptions = {}): Promise<RunResult> {
    return this.#send("resume", `${state} `, JSON.stringify({ vars, input }), opts);
  }

  /** Ends a suspended state. */
  drop(state: number): void {
    if (!this.#closed) this.#proc.stdin.write(`drop ${state}\n`);
  }

  #send(cmd: string, extra: string, json: string, opts: RunOptions): Promise<RunResult> {
    if (this.#closed) return Promise.reject(this.#closed);
    const id = this.#nextId++;
    if (json.includes("\n")) throw new Error("input JSON must be single-line");
    const cp = opts.checkpoints?.length ? opts.checkpoints.join(",") : "-";
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject });
      this.#proc.stdin.write(`${cmd} ${id} ${extra}${opts.timeoutMs ?? 2000} ${cp} ${json}\n`);
    });
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    const exited = new Promise<void>((r) => this.#proc.once("exit", () => r()));
    this.#proc.stdin.end("exit\n");
    await exited;
  }

  #onMessage(msg: any): void {
    if (msg.event === "checkpoint") {
      const list = this.#checkpoints.get(msg.run) ?? [];
      list.push({ state: msg.state, depth: msg.depth });
      this.#checkpoints.set(msg.run, list);
      return;
    }
    if (msg.event !== "result") return;
    const p = this.#pending.get(msg.id);
    if (!p) return;
    this.#pending.delete(msg.id);
    const checkpoints = this.#checkpoints.get(msg.id) ?? [];
    this.#checkpoints.delete(msg.id);
    const body = msg.body ?? { status: "crash" };
    p.resolve({
      id: msg.id,
      ms: msg.ms,
      exit: msg.exit,
      status: body.status,
      value: body.value,
      error: body.error,
      ...(body.unhandled ? { unhandled: true } : {}),
      logs: body.logs ?? [],
      sym: msg.sym ?? undefined,
      checkpoints,
      resumed: msg.resumed,
      zygote: this,
      notes: body.notes,
    });
  }

  #fail(err: Error): void {
    this.#closed = err;
    for (const p of this.#pending.values()) p.reject(err);
    this.#pending.clear();
  }
}

/** Several zygotes over the same bundle; runs go to the least-busy one. */
export class ZygotePool {
  readonly zygotes: Zygote[];

  private constructor(zygotes: Zygote[]) {
    this.zygotes = zygotes;
  }

  static async start(bundlePath: string, size: number, opts: ZygoteOptions = {}): Promise<ZygotePool> {
    const zs = await Promise.all(Array.from({ length: size }, () => Zygote.start(bundlePath, opts)));
    return new ZygotePool(zs);
  }

  run(input: unknown, opts?: RunOptions): Promise<RunResult> {
    let best = this.zygotes[0]!;
    for (const z of this.zygotes) if (z.pendingCount < best.pendingCount) best = z;
    return best.run(input, opts);
  }

  async close(): Promise<void> {
    await Promise.all(this.zygotes.map((z) => z.close()));
  }
}
