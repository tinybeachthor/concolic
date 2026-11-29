// Seeds: inputs from outside exploration (calls passing tests made, inputs a
// validation schema accepts) that a session runs before it solves for new
// ones. Their paths are in the execution tree like any run's, so exploration
// spends its budget on what they do not cover.
import { misfitArgs, UNDEFINED, type TargetSchema } from "../../frontend/src/index.ts";
import type { RunInput } from "./inputs.ts";

export type SeedKind = "test" | "schema";

export type CallOutcome = { status: "return" } | { status: "throw"; name?: string; message?: string };

export interface Seed {
  input: RunInput;
  kind: SeedKind;
  /** the test's full name, or the schema the input was made from */
  source: string;
  file?: string;
  /** what the call did in the test */
  outcome?: CallOutcome;
  /** the test file made the call itself, not code between it and the target */
  direct?: boolean;
  /** modules the test replaces with mocks */
  mocks?: string[];
  /** input.args are as the call passed them: rest arguments not yet gathered */
  call?: boolean;
}

/** a seed whose run here did not end as the call did where it came from */
export interface SeedMismatch {
  source: string;
  file?: string;
  input: RunInput;
  expected: CallOutcome;
  got: CallOutcome;
  mocks?: string[];
}

export interface SeedReport {
  /** seeds run, by where they came from */
  runs: Record<SeedKind, number>;
  /** seeds not run, by reason */
  skipped: Record<string, number>;
  /** branch sides test seeds reached, and sides covered only otherwise */
  sidesByTests: number;
  sidesBeyondTests: number;
  /** findings marked expected because a test asserts them or a schema rejects the input */
  expected: number;
  /** the first mismatches (see MAX_MISMATCHES) */
  mismatches: SeedMismatch[];
}

export const MAX_SEEDS = 500;
/** seeds whose values are tried as answers to later queries */
export const MAX_GUESS_SEEDS = 16;
export const MAX_MISMATCHES = 50;

export function countSkip(skipped: Record<string, number>, reason: string, n = 1): void {
  skipped[reason] = (skipped[reason] ?? 0) + n;
}

/**
 * The seeds a session with `schema` can run: arguments that fit it, one per
 * distinct input (a directly asserted throw wins over other copies),
 * shortest first, at most MAX_SEEDS.
 */
export function prepareSeeds(schema: TargetSchema, seeds: Seed[], skipped: Record<string, number>): Seed[] {
  const byInput = new Map<string, Seed>();
  const asserted = (s: Seed) => s.direct === true && s.outcome?.status === "throw";
  for (const { call, ...seed } of seeds) {
    if (call && schema.params.at(-1)?.rest) {
      const at = schema.params.length - 1;
      seed.input = { ...seed.input, args: [...seed.input.args.slice(0, at), seed.input.args.slice(at)] };
    }
    const why = misfitArgs(schema, seed.input.args);
    if (why) {
      countSkip(skipped, why);
      continue;
    }
    const args = schema.params.map((_p, i) => (i < seed.input.args.length ? seed.input.args[i] : UNDEFINED));
    const s: Seed = { ...seed, input: { args, mocks: seed.input.mocks } };
    const key = JSON.stringify(s.input);
    const prev = byInput.get(key);
    if (!prev || (asserted(s) && !asserted(prev))) byInput.set(key, s);
  }
  const sorted = [...byInput].sort(([a], [b]) => a.length - b.length).map(([, s]) => s);
  if (sorted.length > MAX_SEEDS) countSkip(skipped, `over the limit of ${MAX_SEEDS} seeds`, sorted.length - MAX_SEEDS);
  return sorted.slice(0, MAX_SEEDS);
}
