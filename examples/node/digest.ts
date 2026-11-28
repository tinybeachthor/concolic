// M5 target: uses node:crypto, which the engine does not provide. The
// resulting "not available" failure does not happen on V8, so replay marks
// it engine-divergent instead of reporting a bug.
import { createHash } from "node:crypto";

export function digest(s: string): string {
  if (s.length > 3) return createHash("sha256").update(s).digest("hex");
  return s;
}
