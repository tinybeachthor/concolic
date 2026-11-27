// M2 target: string parsing.
// Planted bug: a day count above 365 throws ("366d" .. "999999d").
export function parseDuration(s: string): number {
  const unit = s.charAt(s.length - 1);
  const digits = s.slice(0, -1);
  if (digits.length === 0 || digits.length > 6) return -1;
  for (let i = 0; i < digits.length; i++) {
    const c = digits.charCodeAt(i);
    if (c < 48 || c > 57) return -1;
  }
  const n = parseInt(digits, 10);
  switch (unit) {
    case "s":
      return n;
    case "m":
      return n * 60;
    case "h":
      return n * 3600;
    case "d":
      if (n > 365) throw new RangeError("planted: day overflow");
      return n * 86400;
  }
  return -1;
}

export type Level = "debug" | "info" | "warn" | "error";

/** Literal-union input and string building. */
export function formatLog(level: Level, msg: string, code?: number): string {
  const tag = level.toUpperCase(); // not modeled: reported as unmodeled-call
  if (level === "error" && code === undefined) throw new Error("planted: error without code");
  if (msg.includes("\n")) return `[${tag}] <multiline>`;
  return code !== undefined ? `[${tag}] ${msg} (${code})` : `[${tag}] ${msg}`;
}
