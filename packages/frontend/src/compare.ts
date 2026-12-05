// What two versions of a function returned, compared as the harness of
// `against` runs does inside the engine (so its branches are ones the solver
// can flip: a result that depends on an input is a different branch for each
// value it could take) and as the controller does on replayed results.
//
// Values are compared by content: arrays element by element, objects by their
// own keys whatever their order, Map and Set entries in insertion order (that
// order is observable), Date by time, NaN with NaN, 0 with -0. A function, a
// symbol or an object a refactor can rebuild without changing behavior is
// never a difference: two functions are equal, class instances compare by
// their own enumerable properties when their constructors have one name.

const MAX_DEPTH = 64;

const isNaNNumber = (x: unknown): boolean => typeof x === "number" && x !== x;

const tag = (x: object): string => Object.prototype.toString.call(x).slice(8, -1);

const has = (o: object, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k);

const named = (x: object): string => {
  const c = Object.getPrototypeOf(x)?.constructor;
  return typeof c === "function" ? c.name : "";
};

/**
 * The path of the first difference between `a` (the changed version's result)
 * and `b` (the base's), or undefined if they agree. Paths read like the code
 * that would reach the value: `result.items[2].price`.
 */
export function difference(a: unknown, b: unknown, path = "result"): string | undefined {
  return walk(a, b, path, new Map(), 0);
}

function walk(a: unknown, b: unknown, path: string, seen: Map<object, Set<object>>, depth: number): string | undefined {
  if (a === b) return undefined;
  if (isNaNNumber(a) && isNaNNumber(b)) return undefined;
  const ta = typeof a;
  if (ta !== typeof b) return path;
  if (ta === "function" || ta === "symbol") return undefined;
  if (ta !== "object") return path;
  if (a === null || b === null) return path;
  const x = a as object;
  const y = b as object;
  if (depth > MAX_DEPTH) return undefined;
  // a pair met on the way down is equal as far as it goes
  let known = seen.get(x);
  if (known?.has(y)) return undefined;
  if (!known) seen.set(x, (known = new Set()));
  known.add(y);

  const kind = tag(x);
  if (kind !== tag(y)) return path;
  if (kind === "Array") return list(x as unknown[], y as unknown[], path, seen, depth, "");
  if (kind === "Date") {
    const [s, t] = [(x as Date).getTime(), (y as Date).getTime()];
    return s === t || (s !== s && t !== t) ? undefined : path;
  }
  if (kind === "RegExp") return String(x) === String(y) ? undefined : path;
  if (kind === "Error") {
    const [e, f] = [x as Error, y as Error];
    return e.name === f.name && e.message === f.message ? undefined : path;
  }
  if (kind === "Map") {
    const [s, t] = [[...(x as Map<unknown, unknown>)], [...(y as Map<unknown, unknown>)]];
    if (s.length !== t.length) return `${path}.size`;
    for (let i = 0; i < s.length; i++) {
      const k = walk(s[i]![0], t[i]![0], `${path}.key[${i}]`, seen, depth + 1);
      if (k !== undefined) return k;
      const v = walk(s[i]![1], t[i]![1], `${path}.value[${i}]`, seen, depth + 1);
      if (v !== undefined) return v;
    }
    return undefined;
  }
  if (kind === "Set") return list([...(x as Set<unknown>)], [...(y as Set<unknown>)], path, seen, depth, "item");
  if (ArrayBuffer.isView(x)) {
    return list(Array.from(x as unknown as ArrayLike<unknown>), Array.from(y as unknown as ArrayLike<unknown>), path, seen, depth, "");
  }
  if (kind === "Promise" || kind === "WeakMap" || kind === "WeakSet") return undefined;
  // plain objects and class instances; a refactor may rename a class, and
  // that is a change worth a look
  if (named(x) !== named(y)) return path;
  const ka = Object.keys(x);
  const kb = Object.keys(y);
  for (const k of ka) {
    if (!has(y, k)) return `${path}.${k}`;
    const d = walk((x as Record<string, unknown>)[k], (y as Record<string, unknown>)[k], `${path}.${k}`, seen, depth + 1);
    if (d !== undefined) return d;
  }
  for (const k of kb) if (!has(x, k)) return `${path}.${k}`;
  return undefined;
}

function list(a: unknown[], b: unknown[], path: string, seen: Map<object, Set<object>>, depth: number, name: string): string | undefined {
  const at = (i: number) => `${path}${name ? "." + name : ""}[${i}]`;
  if (a.length !== b.length) return `${path}${name ? "." + name : ""}.length`;
  for (let i = 0; i < a.length; i++) {
    const d = walk(a[i], b[i], at(i), seen, depth + 1);
    if (d !== undefined) return d;
  }
  return undefined;
}

/** whether two thrown values count as the same failure (messages are often reworded) */
export function sameError(a: unknown, b: unknown): boolean {
  const name = (e: unknown) => (e instanceof Error ? e.name : typeof e === "object" && e !== null && "name" in e ? String((e as { name: unknown }).name) : typeof e);
  return name(a) === name(b);
}

/** what a replayed run came to: the status, and a value or the error's name */
export interface Outcome {
  status: string;
  value?: unknown;
  error?: { name?: string; message?: string };
}

/**
 * The path of the first difference between two outcomes of replayed runs (the
 * values are as the replay encodes them), or undefined if they agree. Both
 * throwing the same kind of error is agreement.
 */
export function outcomeDifference(head: Outcome, base: Outcome): string | undefined {
  if (head.status !== base.status) return `result: ${head.status} where the base ${base.status}`;
  if (head.status === "throw") return head.error?.name === base.error?.name ? undefined : `result: throws ${head.error?.name} where the base throws ${base.error?.name}`;
  if (head.status !== "return") return undefined;
  return difference(head.value, base.value);
}
