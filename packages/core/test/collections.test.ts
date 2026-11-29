// The engine follows inputs through Date, Map and Set. Whatever it follows,
// the results must be those of Node.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { bundleReplay, bundleTarget, extractSchema } from "../../frontend/src/index.ts";
import { replayOnNode, Session, ZygotePool, type RunInput } from "../src/index.ts";

/** performs the operations `script` names on the inputs and logs what they give */
const SOURCE = `
export function ops(a: Date, n: number, m: Map<string, number>, s: Set<number>, keys: string[], script: number[]) {
  const log: unknown[] = [];
  const b = new Date(n);
  for (const op of script) {
    const k = keys.length ? keys[op % keys.length]! : "k";
    switch (op % 24) {
      case 0: log.push(a.getTime(), a.valueOf(), +a, -a); break;
      case 1: log.push(a.getTime() - b.getTime(), +a - n, a.getTime() % 1000); break;
      case 2: log.push(a.setTime(n), a.getTime()); break;
      case 3: log.push(new Date(n + 0.5).getTime(), new Date(a).getTime(), a < b, a <= b, a > b, a >= b); break;
      case 4: log.push(a.getUTCHours(), a.getUTCMinutes(), a.getUTCSeconds(), a.getUTCMilliseconds(), a.getUTCDay()); break;
      case 5: log.push(a.getUTCFullYear(), a.getUTCMonth(), a.getUTCDate()); break;
      case 6: log.push(Math.max(a as any, b as any), Math.min(a as any, n), Math.floor(a as any), Math.abs(a as any), Number(a)); break;
      case 7: log.push(Number.isNaN(a.getTime()), isNaN(a as any), isFinite(b as any), Number.isFinite(n)); break;
      // local-time strings differ between the engines: only UTC ones are compared
      case 8: log.push(typeof ((a as any) + 1), a.toUTCString(), JSON.stringify([a]), a == (b as any)); break;
      case 9: log.push((a as any) * 2, (a as any) / (b as any), (a as any) | 0, ~(a as any), (a as any) >>> 1, (a as any) % 7); break;
      case 10: { let x: any = new Date(n); x++; let y: any = b; y--; log.push(x, y); break; }
      case 11: a.setUTCDate(1); log.push(a.getTime()); break;
      case 12: log.push(m.get(k), m.has(k), m.size); break;
      case 13: m.set(k, n); log.push(m.get(k), m.size); break;
      case 14: log.push(m.delete(k), m.size, m.has(k)); break;
      case 15: m.clear(); log.push(m.size, m.get(k)); break;
      case 16: for (const [key, value] of m) log.push(key, value); log.push([...m.keys()], [...m.values()]); break;
      case 17: m.forEach((value, key) => log.push(value + 1, key)); log.push(Array.from(m)); break;
      case 18: log.push(s.has(n), s.has(op), s.size); break;
      case 19: s.add(n); s.add(op); log.push(s.size, s.has(n)); break;
      case 20: log.push(s.delete(n), s.size); break;
      case 21: for (const x of s) log.push(x); log.push([...s], new Set(keys).size, new Set(keys).has(k)); break;
      case 22: { const copy = new Map(m); copy.set("new", 1); log.push(copy.size, m.size, copy, s); break; }
      case 23: { const own = new Map([["a", 1], ["b", n]]); log.push(own.get(k), own.has(k), s.union(new Set([n])).size); break; }
    }
  }
  return log;
}
`;

let state = 11;
const random = (n: number) => {
  state = (Math.imul(state, 48271) >>> 0) % 2147483647 || 1;
  return state % n;
};
const many = <T>(n: number, make: () => T) => Array.from({ length: n }, make);

function input(): RunInput {
  const n = [0, 1, -1, 86_400_000, 1_767_225_600_123, -62_198_755_200_000, 8_640_000_000_000_000][random(7)]!;
  const keys = many(random(4), () => ["", "a", "b", "tax"][random(4)]!);
  const m = new Map(many(random(4), () => [["", "a", "b", "tax"][random(4)]!, random(20) - 5] as [string, number]));
  const s = new Set(many(random(4), () => random(24)));
  const time = random(5) ? n + random(3) - 1 : null;
  const a = time === null || Math.abs(time) > 8.64e15 ? null : time;
  return { args: [{ $date: a }, n, { $map: [...m] }, { $set: [...s] }, keys, many(1 + random(12), () => random(48))], mocks: {} };
}

describe("Date, Map and Set in the engine", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "concolic-collections-"));
  const file = path.join(dir, "ops.ts");
  writeFileSync(file, SOURCE);
  const target = { file, exportName: "ops" };

  it("give the results Node gives, with inputs followed or not", async () => {
    const schema = extractSchema(target);
    expect(schema.params.map((p) => p.type)).toEqual(["date", "number", "map", "set", "array", "array"]);
    const { bundlePath } = await bundleTarget(target, { schema, outDir: dir });
    const replay = await bundleReplay(schema, { outDir: dir });
    const pool = await ZygotePool.start(bundlePath, 2);
    try {
      let branches = 0;
      for (let run = 0; run < 150; run++) {
        const args = input();
        const node = await replayOnNode(replay, args, 10_000);
        const followed = await pool.run(args);
        expect({ args, status: followed.status, value: followed.value, error: followed.error?.message }).toEqual({
          args,
          status: node.status,
          value: node.value,
          error: node.error?.message,
        });
        branches += followed.sym?.trace.length ?? 0;
        const concrete = followed.sym?.vars.map((v) => v.name) ?? [];
        const plain = await pool.run({ ...args, concrete });
        expect({ args, value: plain.value }).toEqual({ args, value: node.value });
      }
      expect(branches).toBeGreaterThan(500);
    } finally {
      await pool.close();
    }
  }, 120_000);

  it("resume as a run from the start would", async () => {
    const s = await Session.create({ ...target, ledgerDir: path.join(dir, "ledger"), resume: true, verifyResumes: 1, replayOnV8: false, outDir: dir });
    try {
      for (let i = 0; i < 12; i++) await s.runInput(input());
      await s.explore({ maxRuns: 500, timeMs: 45_000 });
      expect(s.resumeStats.mismatches).toBe(0);
      expect(s.resumeStats.verified).toBeGreaterThan(0);
    } finally {
      await s.close();
    }
  }, 90_000);
});
