import { inc } from "./target.ts";

/** swallows the target's error */
export function safeInc(n: number): number {
  try {
    return inc(n);
  } catch {
    return 0;
  }
}
