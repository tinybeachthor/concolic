export function inc(n: number): number {
  if (n < 0) throw new RangeError("negative");
  return n + 1;
}

export default function pick(o: { k: string; v?: number }, list?: number[]): number {
  list?.push(0);
  return o.v ?? 0;
}

export const later = async (s: string): Promise<string> => {
  if (!s) throw new Error("empty");
  return s;
};

export const untouched = 41;
