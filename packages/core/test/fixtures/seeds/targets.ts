// Targets whose deep branches need an input like the ones tests make.

/** the planted bug sits behind validation only a long token passes */
export function session(token: string, n: number): string {
  if (!token.startsWith("session:")) return "no";
  if (token.length !== 40) return "bad length";
  if (token.charAt(20) !== "#") return "bad separator";
  if (n === token.length * 100000 + 7) throw new Error("planted: deep");
  return "ok";
}

export function batch(xs: number[]): number {
  if (xs.length < 9) return 0;
  if (xs[8] === 77) throw new Error("planted: ninth");
  return 1;
}

export function opaque(payload: unknown, tags: Record<string, string>): number {
  const p = payload as { kind: string; size: number };
  if (p === null || typeof p !== "object") return -1;
  if (p.kind === "big" && p.size === 31) throw new Error("planted: opaque");
  if (tags["env"] === "prod") return 2;
  return 1;
}

export function strict(n: number): number {
  if (n < 0) throw new RangeError("negative");
  if (n === 13) throw new Error("unlucky");
  return n;
}
