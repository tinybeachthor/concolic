// Functions called through apply, call, Reflect.apply and bind: what the callee
// returns keeps its symbolic value. Each planted error is reached only by
// following it.

export function applied(a: number, b: number): string {
  if (String.fromCharCode.apply(null, [a, b]) === "ok") throw new Error("applied");
  return "no";
}

export function called(a: number, b: number): string {
  if (String.fromCharCode.call(null, a, b) === "ok") throw new Error("called");
  return "no";
}

export function reflected(a: number, b: number): string {
  if (Reflect.apply(String.fromCharCode, null, [a, b]) === "ok") throw new Error("reflected");
  return "no";
}

export function bound(a: number, b: number): string {
  const first = String.fromCharCode.bind(String, a);
  if (first(b) === "ok") throw new Error("bound");
  return "no";
}

// An input array passed one argument per element: nothing here asks how long it
// is, yet only an array of two reaches the error.

export function fromArray(codes: number[]): string {
  if (String.fromCharCode.apply(null, codes) === "ok") throw new Error("from an array");
  return "no";
}

export function fromSpread(codes: number[]): string {
  if (String.fromCharCode(...codes) === "ok") throw new Error("spread");
  return "no";
}

export function fromReflect(codes: number[]): string {
  if (Reflect.apply(String.fromCharCode, null, codes) === "ok") throw new Error("reflected array");
  return "no";
}

export function fromRest(...codes: number[]): string {
  if (String.fromCharCode(...codes) === "ok") throw new Error("spread rest");
  return "no";
}

export function intoArray(codes: number[]): string {
  const all = [107, ...codes, ...codes.keys()];
  if (all[1] === 111 && all.length === 5) throw new Error("into an array");
  return "no";
}

/** one that grew or shrank: its length is still the input's, give or take */
export function pushedThenSpread(codes: number[]): string {
  codes.push(107);
  if (String.fromCharCode(...codes) === "ok") throw new Error("pushed");
  return "no";
}

export function poppedThenApplied(codes: number[]): string {
  codes.pop();
  if (String.fromCharCode.apply(null, codes) === "ok") throw new Error("popped");
  return "no";
}

/** a length read after the array grew or shrank is the input's, moved by as much */
export function lengthAfterPush(codes: number[]): string {
  codes.push(1);
  if (codes.length === 3) throw new Error("three long");
  return "no";
}

export function lengthAfterPop(codes: number[]): string {
  codes.pop();
  if (codes.length === 2) throw new Error("two left");
  return "no";
}

export function lengthAfterMany(codes: number[]): string {
  codes.push(1);
  codes.push(2);
  codes.pop();
  codes.unshift(3);
  codes.shift();
  codes.shift();
  codes.push(4);
  if (codes.length === 3) throw new Error("three after many");
  return "no";
}

/** an input Set or Map that is spread is as large as the copy says */
export function spreadSet(members: Set<number>): string {
  if ([...members].length === 2) throw new Error("two members");
  return "no";
}

export function spreadMap(entries: Map<string, number>): string {
  if ([...entries].length === 2) throw new Error("two entries");
  if ([...entries.keys()].length === 3) throw new Error("three keys");
  return "no";
}

export function spreadSetIntoCall(members: Set<number>): string {
  if (String.fromCharCode(...members) === "ok") throw new Error("codes of a set");
  return "no";
}

/** a method borrowed for a symbolic receiver */
export function borrowed(s: string): string {
  if ("".charAt.call(s, 1) === "k" && "".charAt.apply(s, [2]) === "q") throw new Error("borrowed");
  if (Reflect.apply("".toUpperCase, s, []) === "ZED") throw new Error("reflected method");
  return "no";
}

export function boundThis(s: string): string {
  const at = "".charAt.bind(s);
  if (at(1) === "k" && at(0) === "o") throw new Error("bound this");
  return "no";
}

/** natives that are models in host/models.js */
export function modeled(s: string): string {
  // typed as one overload: call() would take the last
  const replace: (from: string, to: string) => string = "".replace;
  if (replace.call(s, "-", "+") === "a+b") throw new Error("replaced");
  if (JSON.stringify.apply(null, [s]) === '"hi"') throw new Error("quoted");
  return "no";
}

function scale(this: unknown, n: number): number {
  return n * 3 + 1;
}

export function ownApply(n: number): string {
  if (scale.apply(null, [n]) === 1_000_003) throw new Error("own apply");
  return "no";
}

export function ownCall(n: number): string {
  if (scale.call(null, n) === 1_000_003) throw new Error("own call");
  return "no";
}

export function ownReflect(n: number): string {
  if (Reflect.apply(scale, null, [n]) === 1_000_003) throw new Error("own reflect");
  return "no";
}

export function ownBound(n: number): string {
  const later = scale.bind(null, n);
  if (later() === 1_000_003) throw new Error("own bound");
  return "no";
}

/** forwarders forwarded: call.call, call.apply, a bound function applied */
export function chained(n: number): string {
  if (scale.call.call(scale, null, n) === 1_000_003) throw new Error("call of call");
  if (Function.prototype.call.apply(scale, [null, n]) === 2_000_002) throw new Error("apply of call");
  if (scale.bind(null).apply(null, [n]) === 3_000_001) throw new Error("apply of bound");
  return "no";
}

/** an array-like's length says how many arguments are passed: it is pinned */
export function arrayLike(n: number, s: string): string {
  if (n < 0 || n > 3) return "out";
  const count = (...xs: unknown[]) => xs.length;
  if (count.apply(null, { length: n, 0: s } as unknown as unknown[]) !== n) throw new Error("miscounted");
  return "no";
}

/** nothing here reads a value, so nothing is pinned */
export function handedOn(s: string, n: number): string {
  const later = scale.bind(null, n);
  const id = (x: string) => x;
  const all = id.call(null, s) + id.apply(null, [s]) + Reflect.apply(id, null, [s]) + String(later());
  return all === "" ? "empty" : "some";
}
