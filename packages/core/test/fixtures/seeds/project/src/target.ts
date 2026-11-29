import { limit } from "./db.ts";

/** the planted bug sits behind validation only a long token passes */
export function session(token: string, n: number): string {
  if (!token.startsWith("session:")) return "no";
  if (token.length !== 40) return "bad length";
  if (token.charAt(20) !== "#") return "bad separator";
  if (n === token.length * 100000 + 7) throw new Error("planted: deep");
  return "ok";
}

export function price(order: { qty: number; code: string }): number {
  if (order.qty < 1) throw new RangeError("qty");
  return Math.min(order.qty * 100, limit());
}

export function clamp(n: number): number {
  if (n > 1000) throw new Error("too big");
  return n;
}

export function lookup(query: unknown): string {
  const q = query as { table: string; id: number };
  if (q.table === "users" && q.id === 404) throw new Error("planted: lookup");
  return q.table;
}
