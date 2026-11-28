// Planted bugs behind RegExp.test, toLowerCase, lastIndexOf, for...of over an
// array, and a union of primitive types.

/** `--name[=value]` command-line flags, names case-insensitive */
export function parseFlag(arg: string): string {
  if (!/^--[a-z][a-z-]*(=.*)?$/i.test(arg)) return "not a flag";
  const eq = arg.lastIndexOf("=");
  const name = (eq < 0 ? arg.slice(2) : arg.slice(2, eq)).toLowerCase();
  if (name === "dry-run" && eq > 0 && arg.slice(eq + 1) === "yes") {
    throw new Error("planted: dry-run=yes");
  }
  return name;
}

export function total(items: { qty: number }[]): number {
  let t = 0;
  for (const it of items) t += it.qty;
  if (items.length === 3 && t === 7) throw new Error("planted: three items totalling 7");
  return t;
}

export function strictness(mode: boolean | "lax" | "strict"): number {
  if (mode === "lax") throw new Error("planted: lax mode");
  return mode === true || mode === "strict" ? 2 : 0;
}
