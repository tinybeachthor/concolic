// M4 targets for resume correctness.

function counter(start: number): () => number {
  let c = start;
  return () => ++c;
}

/**
 * Values computed before the symbolic branches live in an object, an array,
 * a closure over the running frame, a detached closure and a promise result.
 * A resumed run must see all of them recomputed for its new input.
 */
export async function stateful(n: number, s: string): Promise<string> {
  const obj = { v: n + 1, label: s + "!" };
  const arr = [n, n * 3];
  const captured = n - 1;
  const get = () => captured;
  const next = counter(n * 10);
  const p = await (async () => n + 5)();
  if (s.length > 4) return "long";
  if (n < 0) return "negative";
  if (obj.v === 8 && arr[1] === 21 && get() === 6 && next() === 71 && p === 12 && obj.label === "hi!") {
    throw new Error("planted: all state consistent");
  }
  return `${obj.label}${arr[1]}`;
}

/** Branches inside a native callback (Array.prototype.map) cannot be checkpointed. */
export function viaMap(xs: number[]): number {
  if (xs.length === 0) return -1;
  return xs.map((x): number => (x > 5 ? 1 : 0)).reduce((a, b) => a + b, 0);
}
