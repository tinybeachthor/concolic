// Resume correctness around native code. Each function computes a value,
// branches on its inputs, and computes the value again, so no input can make it
// throw: a run resumed at one of those branches with a new `a` throws only if
// the first value stayed what it was for the old one. Natives read these values
// from inside arrays, objects and iterators, from callbacks and conversions, or
// hand a stored value back.

/**
 * `other` asks for an input with a different value, which a pinned state must
 * refuse; `n` can change in any state.
 */
function twice(compute: () => unknown, other: boolean, n: number): number {
  const before = compute();
  let side = 0;
  if (other) side = 1;
  if (n === 7) side += 2;
  if (before !== compute()) throw new Error("stale");
  return side;
}

export const arrayJoin = (a: string, n: number): number => twice(() => [[a], "z"].join(), a === "qq", n);
export const objectPlus = (a: string, n: number): number => twice(() => "<" + { toString: () => a }, a === "qq", n);
export const looseEquals = (a: string, n: number): number => twice(() => ([a] as unknown) == "qq", a === "qq", n);
export const objectKey = (a: string, n: number): number =>
  twice(() => Object.keys({ [{ toString: () => a } as unknown as string]: 1 })[0], a === "qq", n);
export const defaultSort = (a: string, n: number): number => twice(() => ["m", a].sort()[0], a === "qq", n);
export const comparator = (a: number, n: number): number => twice(() => [a, 5].sort((x, y) => x - y)[0], a === 9, n);
export const predicate = (a: string, n: number): number => twice(() => ["qq"].filter((v) => v === a).length, a === "qq", n);
export const replacer = (a: string, n: number): number => twice(() => "x-".replace("x", () => a), a === "qq", n);
export const popped = (a: string, n: number): number => twice(() => [a].pop(), a === "qq", n);
export const reduced = (a: number, n: number): number => twice(() => [a, 1].reduce((sum, v) => sum + v, 0), a === 9, n);
export const called = (a: string, n: number): number => twice(() => (() => a).call(null), a === "qq", n);
export const applied = (a: number, n: number): number => twice(() => Math.max.apply(null, [a, 5]), a === 9, n);
export const mapValues = (a: string, n: number): number => twice(() => [...new Map([["k", a]]).values()].join(), a === "qq", n);
export const arrayLike = (a: number, n: number): number => {
  if (a < 0 || a > 20) return -1;
  return twice(() => Array.from({ length: a }).length, a === 9, n);
};
export const boxed = (a: string, n: number): number => twice(() => new String(a).valueOf(), a === "qq", n);
export const compiled = (a: string, n: number): number => twice(() => new RegExp("^" + a).source, a === "qq", n);
export const threw = (a: string, n: number): number =>
  twice(() => {
    try {
      new RegExp(a);
      return "compiles";
    } catch {
      return "throws";
    }
  }, a === "(", n);
export const errorText = (a: string, n: number): number => twice(() => String(new Error(a)), a === "qq", n);
export const yieldedKeys = (a: string, n: number): number =>
  twice(() => {
    function* entries(): Generator<[string, number]> {
      yield [a, 1];
    }
    return Object.keys(Object.fromEntries(entries()))[0];
  }, a === "qq", n);
export const iteratorJoined = (a: string, n: number): number =>
  twice(() => {
    function* values(): Generator<string> {
      yield a;
    }
    return (values() as unknown as { join(sep: string): string }).join(",");
  }, a === "qq", n);

// bound values are kept in the bound function, and read only when it is called
export const boundArg = (a: string, n: number): number => {
  const f = ((x: string) => x).bind(null, a);
  return twice(() => f(), a === "qq", n);
};
export const boundReceiver = (a: string, n: number): number => {
  const f = "".slice.bind(a, 0);
  return twice(() => f(), a === "qq", n);
};
export const forwarded = (a: string, n: number): number =>
  twice(() => "".slice.call(a, 0) + "".slice.apply(a, [1]) + Reflect.apply("".slice, a, [0, 1]), a === "qq", n);
export const appliedArrayLike = (a: number, n: number): number => {
  if (a < 0 || a > 20) return -1;
  const count = (...xs: unknown[]) => xs.length;
  return twice(() => count.apply(null, { length: a } as unknown as unknown[]), a === 9, n);
};

// an input array passed one argument per element
export const spreadArray = (a: number[], n: number): number =>
  twice(() => String.fromCharCode(...a), a[0] === 9, n);
export const appliedArray = (a: number[], n: number): number =>
  twice(() => String.fromCharCode.apply(null, a), a[0] === 9, n);

/**
 * Natives that only move values, given arrays and objects: nothing is pinned,
 * so a state can be resumed with any `a`.
 */
export function moved(a: string, b: number, n: number): number {
  const list = [a, a + "!"];
  const copy = list.slice().concat([a]).reverse();
  const mapped = copy.map((v) => v);
  mapped.forEach(() => undefined);
  const set = new Map([["k", b]]);
  const bag = Object.assign({}, { a, b }, Object.fromEntries(Object.keys({ b }).map((k) => [k, 1])));
  if (n === 7) return set.size;
  if (mapped[0] !== a || bag.a !== a) throw new Error("stale");
  return 0;
}
