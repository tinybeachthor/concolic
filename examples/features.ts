// One function per rule in packages/core/src/features.ts, each with a twin that
// says the same thing in a way exploration can follow.
import { createHash } from "node:crypto";

export function trimmed(s: string): number {
  if (s.trim() === "ok") throw new Error("ok");
  return 0;
}
export function exact(s: string): number {
  if (s === "ok") throw new Error("ok");
  return 0;
}

const PRICES: Record<string, number> = { a: 1, b: 2 };
export function keyed(k: string): number {
  if (PRICES[k] === 2) throw new Error("b");
  return 0;
}
const PRICE_MAP = new Map(Object.entries(PRICES));
export function mapped(k: string): number {
  if (PRICE_MAP.get(k) === 2) throw new Error("b");
  return 0;
}

export function coerced(n: number): number {
  const box = [1];
  if (n + (box as unknown as number) === (5 as unknown)) throw new Error("x");
  return 0;
}
export function converted(n: number): number {
  if (String(n) === "5") throw new Error("x");
  return 0;
}

export function masked(s: string, n: number): number {
  if (s.length > 3) {
    if ((n & 7) === 5) throw new Error("five");
  }
  return 0;
}
export function remainder(s: string, n: number): number {
  if (s.length > 3) {
    if (n % 8 === 5) throw new Error("five");
  }
  return 0;
}

export function power(n: number): number {
  if (2 ** n === 8) throw new Error("cube");
  return 0;
}

export function loose(x: any): number {
  if (x === 1) throw new Error("one");
  return 0;
}
export function typed(x: number): number {
  if (x === 1) throw new Error("one");
  return 0;
}

export function evaluated(n: number): number {
  return eval("n + 1") as number;
}

export function behind(s: string): number {
  return /(?<=a)b/.test(s) ? 1 : 0;
}
export function ahead(s: string): number {
  return /ab/.test(s) ? 1 : 0;
}

export function hashed(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}

export function allowed(s: string): number {
  // concolic-allow unmodeled-call: leading space is part of the format here
  if (s.trim() === "ok") throw new Error("ok");
  return 0;
}
