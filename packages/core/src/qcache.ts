// Solver query cache: exact results and unsat cores, persisted as JSONL.
//
// A query is its declarations and assertions as SMT-LIB text, which is
// self-contained: its answer does not depend on the target's code, so entries
// stay valid across code changes and CI runs. Unsat cores generalize: a query
// containing every assertion of a known unsat core is unsat.
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { ModelValue } from "./solver.ts";

export type CacheEntry =
  | { s: "sat"; m: Record<string, ModelValue> }
  | { s: "unsat" }
  /** gave up within `b` (the per-check budget in ms) */
  | { s: "unknown"; b: number };

type Line = { k: string; e: CacheEntry } | { core: string[] };

export function queryKey(declarations: string[], assertions: string[]): string {
  const h = createHash("sha256");
  for (const d of [...declarations].sort()) h.update(d).update("\n");
  h.update("--\n");
  for (const a of [...new Set(assertions)].sort()) h.update(a).update("\n");
  return h.digest("base64url").slice(0, 32);
}

export class QueryCache {
  readonly file: string | undefined;
  readonly maxEntries: number;
  #entries = new Map<string, CacheEntry>();
  /** cores, each indexed once under one of its assertions */
  #cores: string[][] = [];
  #coreIndex = new Map<string, number[]>();
  #coreKeys = new Set<string>();
  #pending: Line[] = [];

  constructor(file?: string, maxEntries = 200_000) {
    this.file = file;
    this.maxEntries = maxEntries;
    if (file && existsSync(file)) {
      for (const text of readFileSync(file, "utf8").split("\n")) {
        if (!text) continue;
        try {
          const l = JSON.parse(text) as Line;
          if ("core" in l) this.#addCore(l.core);
          else this.#set(l.k, l.e);
        } catch {
          // a torn last line from an interrupted write
        }
      }
    }
  }

  get size(): number {
    return this.#entries.size;
  }

  get(key: string): CacheEntry | undefined {
    const e = this.#entries.get(key);
    if (e) {
      // most recently used last
      this.#entries.delete(key);
      this.#entries.set(key, e);
    }
    return e;
  }

  set(key: string, e: CacheEntry): void {
    const old = this.#entries.get(key);
    if (old && old.s !== "unknown") return;
    this.#set(key, e);
    this.#pending.push({ k: key, e });
  }

  #set(key: string, e: CacheEntry): void {
    this.#entries.delete(key);
    this.#entries.set(key, e);
    if (this.#entries.size > this.maxEntries) this.#entries.delete(this.#entries.keys().next().value!);
  }

  /** a known unsat core contained in `assertions`, if any */
  unsatCore(assertions: Iterable<string>): string[] | undefined {
    const set = assertions instanceof Set ? (assertions as Set<string>) : new Set(assertions);
    for (const a of set) {
      for (const i of this.#coreIndex.get(a) ?? []) {
        const core = this.#cores[i]!;
        if (core.every((x) => set.has(x))) return core;
      }
    }
    return undefined;
  }

  addCore(core: string[]): void {
    if (this.#addCore(core)) this.#pending.push({ core });
  }

  #addCore(core: string[]): boolean {
    if (!core.length) return false;
    const sorted = [...new Set(core)].sort();
    const key = sorted.join("\n");
    if (this.#coreKeys.has(key)) return false;
    this.#coreKeys.add(key);
    const i = this.#cores.push(sorted) - 1;
    // index under the longest assertion: long ones are the most specific
    const anchor = sorted.reduce((a, b) => (b.length > a.length ? b : a));
    const list = this.#coreIndex.get(anchor);
    if (list) list.push(i);
    else this.#coreIndex.set(anchor, [i]);
    return true;
  }

  /** appends new entries to the file; rewrites it when it has grown too long */
  flush(): void {
    if (!this.file || !this.#pending.length) return;
    mkdirSync(path.dirname(this.file), { recursive: true });
    const lines = this.#pending.map((l) => JSON.stringify(l)).join("\n") + "\n";
    this.#pending = [];
    appendFileSync(this.file, lines);
    const n = this.#entries.size + this.#cores.length;
    if (n > this.maxEntries && readFileSync(this.file, "utf8").split("\n").length > 2 * this.maxEntries) {
      const all: Line[] = [...[...this.#entries].map(([k, e]) => ({ k, e })), ...this.#cores.map((core) => ({ core }))];
      writeFileSync(this.file, all.map((l) => JSON.stringify(l)).join("\n") + "\n");
    }
  }
}

const shared = new Map<string, QueryCache>();

/** one cache per file in a process (sessions on the same project share it) */
export function openQueryCache(file: string | undefined): QueryCache {
  if (!file) return new QueryCache();
  const abs = path.resolve(file);
  let c = shared.get(abs);
  if (!c) {
    c = new QueryCache(abs);
    shared.set(abs, c);
  }
  return c;
}
