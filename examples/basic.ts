// Small targets used by the M0 tests and benchmark.

export function add(a: number, b: number): number {
  return a + b;
}

export function classify(n: number): string {
  if (n < 0) return "negative";
  if (n === 0) return "zero";
  if (n > 1000) throw new RangeError(`too big: ${n}`);
  return n % 2 === 0 ? "even" : "odd";
}

export async function delayedDouble(n: number): Promise<number> {
  await null;
  return n * 2;
}

export function spin(): never {
  for (;;) {}
}

let counter = 0;
/** Mutates module state; each run must still see a fresh zygote copy. */
export function bump(): number {
  counter += 1;
  return counter;
}
