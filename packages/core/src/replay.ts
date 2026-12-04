// Replays inputs on real Node (V8) to check that a finding is not an artifact
// of the engine (QuickJS, the shims or the symbolic hooks).
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { RunInput } from "./inputs.ts";
import type { RunError, RunStatus } from "./zygote.ts";

const RUNNER = fileURLToPath(new URL("./replay-runner.mjs", import.meta.url));

export interface ReplayOutcome {
  /** "error": the replay itself failed (see detail) */
  status: RunStatus | "error";
  value?: unknown;
  error?: RunError;
  /** a promise rejected and nothing handled it */
  unhandled?: boolean;
  detail?: string;
  ms: number;
}

/** Runs `input` through a replay bundle (see bundleReplay) in a fresh Node process. */
export function replayOnNode(bundle: string, input: RunInput, timeoutMs: number): Promise<ReplayOutcome> {
  return new Promise((resolve) => {
    const t0 = performance.now();
    const proc = spawn(process.execPath, [RUNNER, bundle], { stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    let err = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      proc.kill("SIGKILL");
    }, timeoutMs);
    proc.stdout.setEncoding("utf8").on("data", (d: string) => (out += d));
    proc.stderr.setEncoding("utf8").on("data", (d: string) => (err += d));
    proc.on("close", (code) => {
      clearTimeout(timer);
      const ms = performance.now() - t0;
      if (timedOut) return resolve({ status: "timeout", ms });
      const line = out.trim().split("\n").pop();
      try {
        const r = JSON.parse(line ?? "");
        return resolve({ status: r.status, value: r.value, error: r.error, ...(r.unhandled ? { unhandled: true } : {}), ms });
      } catch {
        return resolve({ status: "error", detail: `exit code ${code}: ${(err || out).slice(0, 500)}`, ms });
      }
    });
    proc.stdin.end(JSON.stringify(input));
  });
}
