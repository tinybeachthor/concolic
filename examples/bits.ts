// M1 target: bitwise arithmetic and an optional parameter.
export function checksum(a: number, b: number, strict?: boolean): number {
  const h = ((a << 3) ^ b) & 0xff;
  if (h === 0x5a && a > 1000) throw new Error("checksum collision");
  if (strict && (a | b) < 0) throw new RangeError("negative input in strict mode");
  return h;
}

export function label(n: number, name: string): string {
  // `name` is not modeled in M1: it stays concrete
  return n > 10 ? name + "!" : name;
}

/** Parameter types the schema cannot model stay concrete. */
export function lookup(table: Map<string, number>, key: string): number {
  return table.get(key) ?? -1;
}
