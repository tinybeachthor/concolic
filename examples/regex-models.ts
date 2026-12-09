// Targets that branch on what regex exec, replace, match, split and search
// return: the engine follows them through the models in host/models.js.

/** a capture group read after exec */
export function setting(line: string): number {
  const m = /^(\w+)=(\d+)$/.exec(line);
  if (m && m[1] === "port" && Number(m[2]) > 1000) throw new Error("high port");
  return m ? 1 : 0;
}

/** what replace leaves of the string */
export function squeezed(s: string): string {
  if (s.replace(/\s+/g, "") === "abc") throw new Error("spaced abc");
  return s;
}

/** a callback's argument comes from the input */
export function escaped(s: string): string {
  const out = s.replace(/[&<]/g, (c) => (c === "&" ? "&amp;" : "&lt;"));
  if (out === "&amp;&lt;") throw new Error("amp then lt");
  return out;
}

/** the number of matches */
export function digits(s: string): number {
  const n = (s.match(/\d+/g) ?? []).length;
  if (n === 3) throw new Error("three numbers");
  return n;
}

/** the parts after a split */
export function fields(s: string): string {
  const parts = s.split(",");
  if (parts.length > 2 && parts[2] === "x") throw new Error("x in the third field");
  return parts[0] ?? "";
}

/** where search finds it */
export function where(s: string): number {
  const at = s.search(/b+/);
  if (at === 2) throw new Error("b at 2");
  return at;
}

/** a model that gives the wrong answer is caught: the native's answer stands */
const cc = (globalThis as { __cc?: { model(native: unknown, fn: unknown, flags: number): boolean } }).__cc;
cc?.model(String.prototype.trimStart, () => 42, 1);
export function trimmed(s: string): string {
  const t = s.trimStart();
  if (typeof t !== "string") throw new Error("the wrong model was used");
  return t;
}

/** a pattern the models leave to the native: the u flag */
export function unicodeWord(s: string): number {
  const m = /\p{L}+/u.exec(s);
  return m ? m[0].length : 0;
}
