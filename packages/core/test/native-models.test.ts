// The models in host/models.js against the natives they stand in for, in Node:
// the same answer (value, lastIndex, callback calls) on many patterns and subjects.
import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "../../..");
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const models: any = vm.runInThisContext(readFileSync(path.join(root, "host/models.js"), "utf8"));
const DECLINE = models.DECLINE;

/** patterns from lodash, and one or more of each syntax feature */
export const PATTERNS: [string, string][] = [
  ["[&<>\"']", "g"], ["[&<>\"']", ""], ["&(?:amp|lt|gt|quot|#39);", "g"],
  ["^\\s+", ""], ["\\s", ""], ["\\w*$", ""], ["^\\w*$", ""], ["\\\\(\\\\)?", "g"],
  ["^[-+]0x[0-9a-f]+$", "i"], ["^0b[01]+$", "i"], ["^0o[0-7]+$", "i"],
  ["[^\\x00-\\x2f\\x3a-\\x40\\x5b-\\x60\\x7b-\\x7f]+", "g"],
  ["[a-z][A-Z]|[A-Z]{2}[a-z]|[0-9][a-zA-Z]|[a-zA-Z][0-9]|[^a-zA-Z0-9 ]", ""],
  ["[^.[\\]]+|\\[(?:(-?\\d+(?:\\.\\d+)?)|([\"'])((?:(?!\\2)[^\\\\]|\\\\.)*?)\\2)\\]|(?=(?:\\.|\\[\\])(?:\\.|\\[\\]|$))", "g"],
  ["\\.|\\[(?:[^[\\]]*|([\"'])(?:(?!\\1)[^\\\\]|\\\\.)*?\\1)\\]", ""],
  ["a", ""], ["a", "g"], ["a*", "g"], ["a*?", "g"], ["a+", ""], ["a+?b", ""], ["(a)|b", ""], ["(a)|b", "g"],
  ["(a*)*", ""], ["(a*)+", ""], ["(z)((a+)?(b+)?(c))*", ""], ["a{2}", ""], ["a{2,}", "g"], ["a{1,2}?", "g"],
  ["a|ab", ""], ["(?:a|ab)(?:c|bcd)", ""], ["(a)\\1", ""], ["(a)(b)?\\2", ""], ["\\1(a)", ""],
  ["^", ""], ["$", ""], ["^", "gm"], ["$", "gm"], ["^a", "m"], ["a$", "m"], ["\\b", "g"], ["\\B", "g"], ["\\bab", ""],
  [".", ""], [".", "s"], [".*", "g"], [".+", "gs"], ["a.c", ""], ["a.c", "s"],
  ["[abc]", ""], ["[^abc]", "g"], ["[a-c-e]", ""], ["[\\d-x]", ""], ["[\\w.-]+", "g"], ["[\\s\\S]", ""], ["[]", ""], ["[^]", ""],
  ["\\d+", "g"], ["\\D", "g"], ["\\s+", "g"], ["\\S+", "g"], ["\\W", "g"], ["\\t\\n\\v\\f\\r", ""], ["\\x41", ""], ["\\u0041", ""],
  ["\\cJ", ""], ["\\0", ""], ["\\101", ""], ["\\8", ""], ["a{", ""], ["a{,2}", ""], ["x{1", ""], ["]", ""], ["}", ""], ["\\/", ""],
  ["a(?=b)", ""], ["a(?!b)", "g"], ["(?=(a))\\1", ""], ["(?!(a))b", ""], ["(?:a)+", ""], ["(a)?b", "g"],
  ["abc", "i"], ["[a-c]+", "gi"], ["[^a-c]+", "gi"], ["\\w+", "gi"], ["(a)\\1", "i"], ["x*", "y"], ["a", "y"], ["a", "gy"],
  ["^\\d{3}-\\d{4}$", ""], ["(\\d+)-(\\d+)", "g"], ["([a-z]+)@([a-z]+)\\.com", ""], ["^(?:(?:25[0-5]|2[0-4]\\d|1?\\d?\\d)(?:\\.|$)){4}", ""],
  ["é", ""], ["[à-ÿ]", "g"], ["\\u00e9+", "g"],
];

const EXTRA = ["", " ", "a", "b", "ab", "A", "\n", "-", "0", "9", ".", "=", "&", "<", "'", "\"", "[", "]", "\\", "x", "Z", "_", "é", "É"];

const stats = { compared: 0, declined: 0, threw: [] as string[] };

function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

/** subjects: random strings over the pattern's own characters and a few others */
function subjects(source: string, seed: number): string[] {
  const rand = rng(seed);
  const chars = [...new Set([...source.replace(/\\[a-zA-Z0-9]|[\\^$.*+?()[\]{}|]/g, ""), ...EXTRA])];
  const out = new Set<string>(["", "aaa", "abcabc", "a=1;b=22", "  x y  ", "AbC dEf", "[0].a['b']", "&amp;<>\"'"]);
  for (let n = 0; n < 40; n++) {
    let t = "";
    const len = Math.floor(rand() * 9);
    for (let j = 0; j < len; j++) t += chars[Math.floor(rand() * chars.length)];
    out.add(t);
  }
  return [...out];
}

function make(source: string, flags: string): RegExp | undefined {
  try {
    return new RegExp(source, flags);
  } catch {
    return undefined;
  }
}

/** what a call returns or throws, with the regexps' lastIndex after it */
function observe(f: () => unknown, ...rxs: RegExp[]): unknown {
  let r: unknown;
  try {
    r = f();
  } catch (e) {
    r = { threw: (e as Error).name };
  }
  return { r: JSON.parse(JSON.stringify(r === undefined ? "undefined" : r, (_, v) => (v === undefined ? "<undefined>" : v))), arr: Array.isArray(r) ? { index: (r as any).index, input: (r as any).input } : undefined, li: rxs.map((x) => x.lastIndex) };
}

/** run the model; a declined call is not compared */
function viaModel(fn: (...a: unknown[]) => unknown, self: unknown, args: unknown[], rxs: RegExp[]): unknown {
  let r: unknown;
  try {
    r = fn.apply(self, args);
  } catch (e) {
    // a model may throw where the native would not (it then falls back to the native)
    stats.threw.push(String((e as Error).message));
    return "decline";
  }
  if (r === DECLINE) {
    stats.declined++;
    return "decline";
  }
  return observe(() => r, ...rxs);
}

describe("models agree with the natives", () => {
  for (const [source, flags] of PATTERNS) {
    const probe = make(source, flags);
    if (!probe) continue;
    test(`/${source}/${flags}`, () => {
      const subs = subjects(source, source.length * 31 + flags.length);
      let compared = 0;
      for (const s of subs) {
        for (const start of [0, 1, 3]) {
          // exec and test
          for (const [name, model, native] of [
            ["exec", models.exec, RegExp.prototype.exec],
            ["test", models.test, RegExp.prototype.test],
          ] as const) {
            const a = make(source, flags)!;
            const b = make(source, flags)!;
            a.lastIndex = b.lastIndex = start;
            const m = viaModel(model, a, [s], [a]);
            if (m === "decline") continue;
            expect(m, `${name} ${JSON.stringify(s)} from ${start}`).toEqual(observe(() => (native as (this: RegExp, s: string) => unknown).call(b, s), b));
            compared++;
            stats.compared++;
          }
        }
        const args: [string, (rx: RegExp) => unknown, (rx: RegExp) => unknown][] = [
          ["replace $", (rx) => models.regexpReplace.call(rx, s, "[$&|$1|$`|$'|$$|$0|$10]"), (rx) => (rx as any)[Symbol.replace](s, "[$&|$1|$`|$'|$$|$0|$10]")],
          ["replace str", (rx) => models.replace.call(s, rx, "-"), (rx) => s.replace(rx, "-")],
          ["replace fn", (rx) => models.regexpReplace.call(rx, s, (...a: unknown[]) => `<${a.map(String).join(",")}>`), (rx) => (rx as any)[Symbol.replace](s, (...a: unknown[]) => `<${a.map(String).join(",")}>`)],
          ["match", (rx) => models.stringMatch.call(s, rx), (rx) => s.match(rx)],
          ["search", (rx) => models.stringSearch.call(s, rx), (rx) => s.search(rx)],
          ["split", (rx) => models.stringSplit.call(s, rx), (rx) => s.split(rx)],
          ["split 2", (rx) => models.stringSplit.call(s, rx, 2), (rx) => s.split(rx, 2)],
        ];
        for (const [name, model, native] of args) {
          const a = make(source, flags)!;
          const b = make(source, flags)!;
          if (name.startsWith("replaceAll") && !a.global) continue;
          const m = viaModel(() => model(a), undefined, [], [a]);
          if (m === "decline") continue;
          expect(m, `${name} ${JSON.stringify(s)}`).toEqual(observe(() => native(b), b));
          compared++;
          stats.compared++;
        }
      }
      // a pattern may be declined (not an error), but most are modeled
      void compared;
    });
  }

  test("string patterns", () => {
    const strs = ["", "a", "abc", "a,b,,c", ",a,", "aaaa", "a b  c", "xyzxyz"];
    for (const s of strs) {
      for (const sep of ["", ",", "a", "aa", " ", "xyz", "q"]) {
        expect(models.stringSplit.call(s, sep)).toEqual(s.split(sep));
        expect(models.stringSplit.call(s, sep, 2)).toEqual(s.split(sep, 2));
        expect(models.replace.call(s, sep, "[$&]")).toEqual(s.replace(sep, "[$&]"));
        expect(models.replaceAll.call(s, sep, "[$&]")).toEqual(s.replaceAll(sep, "[$&]"));
        expect(models.replaceAll.call(s, sep, (m: string, i: number) => `<${m}${i}>`)).toEqual(s.replaceAll(sep, (m: string, i: number) => `<${m}${i}>`));
      }
    }
  });

  test("what was compared", () => {
    expect(stats.compared).toBeGreaterThan(5000);
    expect(stats.threw).toEqual([]);
    expect(stats.declined).toBeLessThan(stats.compared);
  });

  test("most patterns of the list are modeled", () => {
    let declined = 0;
    for (const [source, flags] of PATTERNS) {
      const rx = make(source, flags);
      if (!rx) continue;
      if (models.exec.call(rx, "abc") === DECLINE) declined++;
    }
    expect(declined).toBeLessThan(6);
  });
});
