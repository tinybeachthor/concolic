// Parameter types that need more than a flat object or array: each function
// has a bug behind a value only a model of its type can build.

/** rest parameters arrive one argument each */
export function sum(first: number, ...rest: number[]): number {
  // the type rules this out: reached only if the rest arrives as one array
  if (typeof rest[0] === "object") throw new Error("rest arrived as one argument");
  let total = first;
  for (const x of rest) total += x;
  if (rest.length === 2 && total === 42) throw new Error("planted: three numbers adding to 42");
  return total;
}

type Cup = { kind: "small"; size: 1 | 2 | 3 } | { kind: "large"; size: 10 | 20 | 30 };

/** two variants share a field name with different literals */
export function cup(c: Cup): string {
  if (c.kind === "small") return c.size === 3 ? "tall" : "short";
  if (c.size === 30) throw new Error("planted: the largest cup");
  return "wide";
}

interface Owner {
  name: string;
}
interface Quota {
  used: number;
  limit: number;
}

/** an intersection is one object with both sets of fields */
export function quota(account: Owner & Quota): string {
  if (account.used > account.limit && account.name === "root") throw new Error("planted: root over quota");
  return account.name;
}

declare const verified: unique symbol;
type Verified = Owner & { readonly [verified]: true };

/** a brand on an object is not a field */
export function greet(user: Verified): string {
  if (user.name === "admin") throw new Error("planted: the verified admin");
  return `hello ${user.name}`;
}

/** a type parameter holds anything its constraint allows */
export function largest<T extends { size: number }>(items: T[]): number {
  let best = 0;
  for (const item of items) if (item.size > best) best = item.size;
  if (items.length === 2 && best === 77) throw new Error("planted: two items, the larger 77");
  return best;
}

/** a tuple has a fixed length and a type per position */
export function point(p: [string, number]): number {
  const [label, x] = p;
  if (label === "origin" && x !== 0) throw new Error("planted: the origin moved");
  return x;
}

/** optional elements may be missing */
export function range(r: [number, number?]): number {
  const [from, to] = r;
  if (to !== undefined && to < from) throw new Error("planted: a backwards range");
  return from;
}

/** a rest element after required ones gives a minimum length */
export function head(xs: [number, ...number[]]): number {
  if (xs.length === 3 && xs[0] === 9) throw new Error("planted: three starting with nine");
  return xs[0] * xs.length;
}

/** a string or a list of them */
export function tags(value: string | string[]): number {
  if (typeof value === "string") {
    if (value === "*") throw new Error("planted: the wildcard");
    return 1;
  }
  if (value.length === 2 && value[1] === "root") throw new Error("planted: root as second tag");
  return value.length;
}

/** a string or an object */
export function source(input: string | { url: string; retries: number }): string {
  if (typeof input === "string") return input;
  if (input.retries === 99 && input.url === "x:") throw new Error("planted: ninety-nine retries");
  return input.url;
}

/** objects told apart by the fields they have */
export function lookupBy(query: { id: number } | { name: string; exact?: boolean }): string {
  if ("id" in query) {
    if (query.id === 31337) throw new Error("planted: the reserved id");
    return String(query.id);
  }
  if (query.exact && query.name === "nobody") throw new Error("planted: nobody exactly");
  return query.name;
}

/** two shapes with parts: their variables are named apart */
export function sized(v: { width: number; height: number } | [number, number, number]): number {
  if (Array.isArray(v)) {
    if (v[2] === 512) throw new Error("planted: depth 512");
    return v[0] * v[1] * v[2];
  }
  if (v.width === 640 && v.height === 480) throw new Error("planted: vga");
  return v.width * v.height;
}

/** a member that cannot be generated leaves the others */
export function matcher(pattern: RegExp | string): boolean {
  if (typeof pattern === "string") {
    if (pattern === "(?)") throw new Error("planted: the empty group");
    return pattern.length > 0;
  }
  return pattern.global;
}

/** both null and undefined are tried */
export function label(name: string | null | undefined): string {
  if (name === undefined) return "unset";
  if (name === null) throw new Error("planted: a null name");
  if (name === "anon") throw new Error("planted: the anonymous name");
  return name;
}

type Meters = number & { readonly __unit: "m" };

/** brands on tuple and union members */
export function measure(v: [Meters, Meters] | "none"): number {
  if (v === "none") return 0;
  if (v[0] + v[1] === 100) throw new Error("planted: a hundred meters");
  return v[0];
}

/** a union of variants whose same-named fields have different shapes */
export function payload(m: { type: "one"; data: { n: number } } | { type: "many"; data: number[] }): number {
  if (m.type === "one") {
    if (m.data.n === 77) throw new Error("planted: one with 77");
    return m.data.n;
  }
  if (m.data.length === 2 && m.data[0] === 5) throw new Error("planted: many starting with five");
  return m.data.length;
}

const DAY = 86_400_000;

/** two dates and the time between them */
export function stay(from: Date, to: Date): number {
  if (to < from) throw new Error("planted: leaving before arriving");
  const nights = Math.floor((to.getTime() - from.getTime()) / DAY);
  if (to.valueOf() - from.valueOf() > 30 * DAY && nights === 45) throw new Error("planted: forty-five nights");
  return nights;
}

/** arithmetic and comparisons on Date objects themselves */
export function elapsed(start: Date, end: Date): number {
  const ms = +end - +start;
  if (ms > 0 && ms % 1000 === 123 && end > new Date(2000000000000)) throw new Error("planted: a late odd interval");
  return ms;
}

/** the time of day and the weekday */
export function opening(at: Date): string {
  if (at.getUTCDay() === 0 && at.getUTCHours() === 3 && at.getUTCMinutes() === 30) throw new Error("planted: sunday night");
  return "closed";
}

/** an Invalid Date is an input too */
export function parsed(when: Date): number {
  if (Number.isNaN(when.getTime())) throw new Error("planted: an invalid date");
  if (when.getTime() === 0) throw new Error("planted: the epoch");
  return when.getTime();
}

/** an entry that must be there, and one that must not */
export function price(prices: Map<string, number>, item: string): number {
  const found = prices.get(item);
  if (found === undefined) {
    if (item === "gift") throw new Error("planted: a gift without a price");
    return 0;
  }
  if (item === "tax" && found < 0) throw new Error("planted: negative tax");
  return found;
}

/** two entries compared */
export function transfer(balances: Map<string, number>): number {
  if (!balances.has("from") || !balances.has("to")) return 0;
  const [a, b] = [balances.get("from")!, balances.get("to")!];
  if (a > 0 && a === b * 3 && b === 17) throw new Error("planted: triple balance");
  return a - b;
}

/** iteration and size */
export function inventory(stock: Map<number, { count: number }>): number {
  let total = 0;
  for (const [, item] of stock) total += item.count;
  if (stock.size === 3 && total === 100) throw new Error("planted: three items totalling 100");
  let largest = 0;
  stock.forEach((item, id) => {
    if (item.count > largest) largest = id;
  });
  if (largest === 8) throw new Error("planted: item eight is largest");
  return total;
}

/** membership, size and duplicates */
export function roles(granted: Set<string>, wanted: string[]): number {
  if (granted.has("admin") && granted.size === 2) throw new Error("planted: admin with one more");
  const unique = new Set(wanted);
  if (wanted.length === 3 && unique.size === 1) throw new Error("planted: three of the same");
  return unique.size;
}

/** a table of the target's own, looked up with an input */
export function status(code: string): number {
  const table = new Map([
    ["ok", 200],
    ["teapot", 418],
  ]);
  const n = table.get(code);
  if (n === 418) throw new Error("planted: the teapot");
  return n ?? 0;
}

/** a union with a Date */
export function since(value: Date | string | number): string {
  if (typeof value === "string") {
    if (value === "now") throw new Error("planted: now");
    return value;
  }
  if (typeof value === "number") return "n";
  if (value.getTime() === 86_400_000) throw new Error("planted: the second day");
  return "d";
}
