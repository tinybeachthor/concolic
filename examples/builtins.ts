// Builtins that exploration follows through a symbolic value:
// String.fromCharCode and isNaN in the engine, JSON.stringify as a model
// (host/models.js). Each planted error is reached only by following them.

export function fromOne(code: number): string {
  if (String.fromCharCode(code) === "Q") throw new Error("Q");
  return "no";
}

export function caesar(s: string): string {
  if (s.length === 2 && String.fromCharCode(s.charCodeAt(0) + 1, s.charCodeAt(1) + 1) === "IJ") throw new Error("shifted");
  return "no";
}

export function spread(a: number, b: number): string {
  const codes = [a, b];
  if (String.fromCharCode(...codes) === "ok") throw new Error("spread");
  return "no";
}

export function quoted(s: string): string {
  const j = JSON.stringify(s);
  if (j === '"hi"') throw new Error("hi");
  if (j.length > 3 && j.charAt(1) === "\\") throw new Error("starts with an escape");
  return "no";
}

export function record(user: { name: string; tags: string[]; age?: number; admin: boolean; note: string | null }): string {
  const j = JSON.stringify(user);
  if (j.includes('"admin":true') && j.includes('"age":7,')) throw new Error("admin of seven");
  if (j === '{"name":"x","tags":["y"],"admin":false,"note":null}') throw new Error("exact record");
  return "no";
}

export function indented(a: string, n: number): string {
  const j = JSON.stringify({ a, list: [n, a] }, null, 2);
  if (j === '{\n  "a": "q",\n  "list": [\n    3,\n    "q"\n  ]\n}') throw new Error("indented");
  return "no";
}

export function escapes(s: string): string {
  const j = JSON.stringify({ s });
  if (j === '{"s":"a\\"b"}') throw new Error("a quote");
  if (j === '{"s":"\\\\"}') throw new Error("a backslash");
  return "no";
}

export function numeric(s: string): string {
  if (isNaN(s as unknown as number)) return "nan";
  if (s === "0x1F") throw new Error("hex");
  if (s === " 12.5e3 ") throw new Error("spaced float");
  if (s === "-Infinity") throw new Error("infinity");
  return "num";
}

export function notNumeric(s: string): string {
  if (!isNaN(s as unknown as number)) return "num";
  if (s === "12a") throw new Error("trailing letter");
  return "nan";
}

export function blank(s: string): string {
  if (!isNaN(s as unknown as number) && s.length === 0) throw new Error("empty counts as zero");
  return "";
}

export function parsed(s: string): string {
  if (isNaN(parseInt(s)) && s.startsWith("0x")) throw new Error("bare 0x");
  if (!isNaN(parseInt(s, 10)) && s.startsWith("  +")) throw new Error("signed");
  if (!isNaN(parseInt(s, 10)) && s.endsWith("px")) throw new Error("pixels");
  return "";
}

export function converted(s: string): string {
  const n = Number(s);
  if (Number.isNaN(n)) return "no";
  if (n === 77) throw new Error("seventy-seven");
  return "num";
}

/** an object with a toJSON is left to the native: its code is not run twice */
export function custom(s: string): string {
  const o = { s, toJSON: () => ({ t: s + "!" }) };
  if (JSON.stringify(o) === '{"t":"hi!"}') throw new Error("custom");
  return "no";
}

/** what the engine itself does with values (console.log) runs no model */
export function logged(s: string, n: number): number {
  console.log({ s, n }, s);
  return n > 3 ? 1 : 0;
}
