import { afterAll, describe, expect, it } from "vitest";
import { LRE_FLAG, RegexUnsupported, regexTestTerm, Solver, strLit } from "../src/index.ts";

const FLAG_BITS: Record<string, number> = {
  i: LRE_FLAG.IGNORECASE, s: LRE_FLAG.DOTALL, u: LRE_FLAG.UNICODE, m: LRE_FLAG.MULTILINE,
};
const bits = (flags: string) => [...flags].reduce((b, c) => b | FLAG_BITS[c]!, 0);

const solver = new Solver({ timeoutMs: 5000 });
afterAll(() => solver.close());

/** does Z3 agree with JS on re.test(s) for each string? */
async function agree(re: RegExp, strings: string[]) {
  const wrong: string[] = [];
  for (const s of strings) {
    const term = regexTestTerm(strLit(s), re.source, bits(re.flags));
    const r = await solver.check([], [term], []);
    const z3 = r.status === "sat";
    if (z3 !== re.test(s)) wrong.push(`${JSON.stringify(s)}: js=${re.test(s)} z3=${z3}`);
  }
  return wrong;
}

// deterministic pseudo-random strings over an alphabet with the usual suspects
function samples(n: number, seed = 7): string[] {
  const alphabet = 'aAbBcCzZ09-_.;=%" \t\n\\/~\u007fé x';
  const out = ["", "a", "abc", "ABC", "123", "-12", "a.b", "a\nb", "colour", "Color", "foo.example.com", ".x.y", "a-", "x--y", "%41"];
  let x = seed;
  const rnd = () => ((x = (x * 1103515245 + 12345) & 0x7fffffff), x);
  for (let i = 0; i < n; i++) {
    let s = "";
    const len = rnd() % 8;
    for (let j = 0; j < len; j++) s += alphabet[rnd() % alphabet.length];
    out.push(s);
  }
  return out;
}

describe("regex → SMT", () => {
  const patterns: RegExp[] = [
    // jshttp/cookie
    /^[!-:<>-~]+$/,
    /^[!-:<-~]*$/,
    /[\u0000- \u007F-￿",;\\%]/,
    /^([.]?[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)([.][a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/i,
    /^[ -:=-~]*$/,
    /^-?\d+$/,
    // general
    /a|b$/, /^(?:ab)+c?$/, /x{2,3}/, /[^a-c]/i, /\s\w\W/, /a.b/, /a.b/s, /^\d{1,2}-\d+$/,
    /[-a]/, /[a-]/, /\x41B/, /colou?r/i, /^$/, /(?<word>[a-z]+)=/, /[\d.]+/, /^[^\s;]*$/,
    /a{2,}/, /^(a|bc)*?d$/, /\\/, /[\]]/, /\//,
  ];
  const strs = samples(40);
  for (const re of patterns) {
    it(`agrees with JS on ${re}`, async () => {
      expect(await agree(re, strs)).toEqual([]);
    });
  }

  it("rejects what it cannot model", () => {
    for (const re of [/(a)\1/, /a(?=b)/, /\bfoo/, /^a/m, /\p{L}/u]) {
      expect(() => regexTestTerm('"x"', re.source, bits(re.flags)), String(re)).toThrow(RegexUnsupported);
    }
  });
});
