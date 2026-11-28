// Sets of integers as sorted, disjoint, closed intervals: the characters (code
// points) a position of a string may hold, or the values a number may take.

export type Ranges = readonly (readonly [number, number])[];

/** the largest code point of SMT-LIB's string theory */
export const MAX_CODE = 0x2ffff;

export const ALL_CHARS: Ranges = [[0, MAX_CODE]];
export const NO_CHARS: Ranges = [];
export const DIGITS: Ranges = [[48, 57]];

/** past this many intervals a union is widened by closing the smallest gaps */
const MAX_INTERVALS = 24;

export const single = (c: number): Ranges => [[c, c]];

export function has(r: Ranges, x: number): boolean {
  for (const [a, b] of r) {
    if (x < a) return false;
    if (x <= b) return true;
  }
  return false;
}

/** the one member of `r`, if it has exactly one */
export function only(r: Ranges): number | undefined {
  return r.length === 1 && r[0]![0] === r[0]![1] ? r[0]![0] : undefined;
}

export function intersect(x: Ranges, y: Ranges): Ranges {
  if (x === y) return x;
  const out: [number, number][] = [];
  for (let i = 0, j = 0; i < x.length && j < y.length; ) {
    const lo = Math.max(x[i]![0], y[j]![0]);
    const hi = Math.min(x[i]![1], y[j]![1]);
    if (lo <= hi) out.push([lo, hi]);
    if (x[i]![1] < y[j]![1]) i++;
    else j++;
  }
  return out;
}

export function intersects(x: Ranges, y: Ranges): boolean {
  for (let i = 0, j = 0; i < x.length && j < y.length; ) {
    if (Math.max(x[i]![0], y[j]![0]) <= Math.min(x[i]![1], y[j]![1])) return true;
    if (x[i]![1] < y[j]![1]) i++;
    else j++;
  }
  return false;
}

/** x without the members of y */
export function subtract(x: Ranges, y: Ranges): Ranges {
  let out: Ranges = x;
  for (const [a, b] of y) {
    const next: [number, number][] = [];
    for (const [c, d] of out) {
      if (d < a || c > b) {
        next.push([c, d]);
        continue;
      }
      if (c < a) next.push([c, a - 1]);
      if (d > b) next.push([b + 1, d]);
    }
    out = next;
  }
  return out;
}

/** the union (or, past MAX_INTERVALS, a superset of it) */
export function unite(...sets: Ranges[]): Ranges {
  if (sets.length === 1) return sets[0]!;
  const all = sets.flat().sort((a, b) => a[0] - b[0]);
  const out: [number, number][] = [];
  for (const [a, b] of all) {
    const last = out[out.length - 1];
    if (last && a <= last[1] + 1) last[1] = Math.max(last[1], b);
    else out.push([a, b]);
  }
  while (out.length > MAX_INTERVALS) {
    let at = 1;
    for (let i = 2; i < out.length; i++) if (out[i]![0] - out[i - 1]![1] < out[at]![0] - out[at - 1]![1]) at = i;
    out[at - 1]![1] = out[at]![1];
    out.splice(at, 1);
  }
  return out;
}

export function subset(x: Ranges, y: Ranges): boolean {
  let j = 0;
  for (const [a, b] of x) {
    while (j < y.length && y[j]![1] < a) j++;
    if (j >= y.length || y[j]![0] > a || y[j]![1] < b) return false;
  }
  return true;
}

export function equal(x: Ranges, y: Ranges): boolean {
  return x === y || (x.length === y.length && x.every(([a, b], i) => a === y[i]![0] && b === y[i]![1]));
}

/** every member moved by `d` */
export function shift(r: Ranges, d: number): Ranges {
  return r.map(([a, b]) => [a + d, b + d] as const);
}
