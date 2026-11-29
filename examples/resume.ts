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

/*
 * Reads of one character. Later branches move the index in or past the end of
 * the string, where the read is NaN or undefined and depends on no input.
 */

export function readCharCode(s: string, i: number): string {
  const c = s.charCodeAt(i);
  if (s !== "ab") return "other";
  let r = "";
  if (c === 97) r += "first";
  if (i > 5) r += "past";
  if (c === 98) r += "second";
  return r;
}

export function readAt(s: string, i: number): string {
  const c = s.at(i);
  if (s !== "ab") return "other";
  let r = "";
  if (c === "a") r += "first";
  if (i > 5) r += "past";
  if (i < -5) r += "before";
  if (c === "b") r += "second";
  return r;
}

export function readIndex(s: string, i: number): string {
  const c = s[i];
  if (s !== "ab") return "other";
  let r = "";
  if (c === "a") r += "first";
  if (i > 5) r += "past";
  if (c === "b") r += "second";
  return r;
}

/** The same reads at constant indexes. */
export function readConstant(s: string): string {
  const c = s.charCodeAt(2);
  const d = s.at(-4);
  const e = s[1];
  if (s.length > 5) return "long";
  let r = "";
  if (s.length < 2) r += "short";
  if (c === 97) r += "a";
  if (d === "b") r += "b";
  if (e === "c") r += "c";
  return r;
}
