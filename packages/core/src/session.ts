// A concolic exploration session over one target function.
//
// Loop: run an input in a forked zygote -> read its symbolic branch trace ->
// add it to the execution tree -> pick an unexplored branch side (frontier)
// -> ask Z3 for an input that follows the same prefix and flips that branch
// -> run it -> repeat. Findings (throws, timeouts, crashes) and branch
// coverage are collected along the way.
import { originalPositionFor, TraceMap } from "@jridgewell/trace-mapping";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { bundleTarget, defaultArgs, extractSchema, type TargetSchema } from "../../frontend/src/index.ts";
import { applyModel, nodeForVar } from "./inputs.ts";
import { Solver, type ModelValue } from "./solver.ts";
import {
  SmtTranslator,
  smtVarName,
  strLit,
  SymKind,
  usesBitwise,
  type NumberSort,
  type SymTrace,
  type SymVar,
} from "./sym.ts";
import { ZygotePool, type RunResult, type RunStatus } from "./zygote.ts";

export type Strategy = "coverage" | "dfs" | "bfs";

export interface SessionOptions {
  file: string;
  exportName: string;
  tsconfig?: string;
  outDir?: string;
  /** how numbers are modeled; Int is exact for integer-valued code */
  numberSort?: NumberSort;
  /** numeric inputs are kept within [-bound, bound] */
  numberBound?: number;
  runTimeoutMs?: number;
  solverTimeoutMs?: number;
  /** branches deeper than this in a trace are not flipped */
  maxDepth?: number;
  poolSize?: number;
}

export interface SourceLoc {
  file: string;
  line: number;
  column: number;
}

/** Status of one side of a branch in the execution tree. */
export type SideStatus = "seen" | "open" | "infeasible" | "unknown" | "diverged" | "unsupported";

interface TreeNode {
  /** branch site reached after this prefix */
  site?: string;
  children: [TreeNode | undefined, TreeNode | undefined];
  status: [SideStatus | undefined, SideStatus | undefined];
}

export interface FrontierItem {
  id: number;
  site: string;
  /** branch condition value this item tries to reach */
  dir: boolean;
  depth: number;
  status: SideStatus;
  /** run whose path prefix this item extends */
  fromRun: number;
  node: TreeNode;
}

export interface RunRecord {
  id: number;
  args: unknown[];
  status: RunStatus;
  value?: unknown;
  error?: RunResult["error"];
  decisions: [site: string, taken: boolean][];
  /** frontier item this run was solved for */
  forItem?: number;
  ms: number;
  /** SMT translators by number encoding, created on demand */
  translators: Map<NumberSort, SmtTranslator>;
  sym?: SymTrace;
}

export interface Finding {
  id: number;
  key: string;
  kind: Exclude<RunStatus, "return">;
  name?: string;
  message?: string;
  location?: SourceLoc;
  args: unknown[];
  firstRun: number;
  count: number;
}

export interface SiteInfo {
  site: string;
  bundle: { line: number; col: number };
  source?: SourceLoc;
  covered: [boolean, boolean];
}

export interface UnmodeledEvent {
  kind: string;
  detail: string;
  source?: SourceLoc;
  count: number;
}

export interface ExploreOptions {
  strategy?: Strategy;
  maxRuns?: number;
  timeMs?: number;
}

export interface ExploreReport {
  runs: number;
  totalRuns: number;
  solverCalls: number;
  elapsedMs: number;
  stopped: "exhausted" | "maxRuns" | "time";
  newFindings: Finding[];
  coverage: { sites: number; sidesCovered: number; sidesTotal: number };
  frontier: Record<SideStatus, number>;
}

/** first solver tier: small numbers and short printable strings */
const SMALL = { number: 10_000, strLen: 12, chars: ["\\u{20}", "\\u{7e}"] };
/** second tier (character bounds are SMT-LIB escapes) */
const LARGE = { strLen: 256, chars: ["\\u{0}", "\\u{ffff}"] };

export class Session {
  readonly schema: TargetSchema;
  readonly opts: Required<Omit<SessionOptions, "tsconfig" | "outDir">>;
  readonly runs: RunRecord[] = [];
  readonly items: FrontierItem[] = [];
  readonly sites = new Map<string, SiteInfo>();
  readonly findingsByKey = new Map<string, Finding>();
  readonly events = new Map<string, UnmodeledEvent>();
  solverCalls = 0;
  /** solver errors (malformed queries), most recent last */
  readonly solverErrors: string[] = [];
  nondeterministic = 0;

  #root: TreeNode = { children: [undefined, undefined], status: [undefined, undefined] };
  #pool: ZygotePool;
  #solver: Solver;
  #map: TraceMap;
  #mapDir: string;

  private constructor(
    schema: TargetSchema,
    opts: Session["opts"],
    pool: ZygotePool,
    solver: Solver,
    map: TraceMap,
    mapDir: string,
  ) {
    this.schema = schema;
    this.opts = opts;
    this.#pool = pool;
    this.#solver = solver;
    this.#map = map;
    this.#mapDir = mapDir;
  }

  static async create(o: SessionOptions): Promise<Session> {
    const opts = {
      file: o.file,
      exportName: o.exportName,
      numberSort: o.numberSort ?? "Int",
      numberBound: o.numberBound ?? 2 ** 31,
      runTimeoutMs: o.runTimeoutMs ?? 2000,
      solverTimeoutMs: o.solverTimeoutMs ?? 5000,
      maxDepth: o.maxDepth ?? 2000,
      poolSize: o.poolSize ?? 1,
    };
    const target = { file: o.file, exportName: o.exportName };
    const schema = extractSchema(target, { tsconfig: o.tsconfig });
    const { bundlePath, mapPath } = await bundleTarget(target, { schema, outDir: o.outDir });
    const map = new TraceMap(JSON.parse(await readFile(mapPath, "utf8")));
    const pool = await ZygotePool.start(bundlePath, opts.poolSize);
    const solver = new Solver({ timeoutMs: opts.solverTimeoutMs });
    return new Session(schema, opts, pool, solver, map, path.dirname(mapPath));
  }

  async close(): Promise<void> {
    this.#solver.close();
    await this.#pool.close();
  }

  // ---- running -----------------------------------------------------------

  /** Runs one concrete input and adds its path to the tree. */
  async runInput(args: unknown[], forItem?: FrontierItem): Promise<RunRecord> {
    const r = await this.#pool.run({ args }, { timeoutMs: this.opts.runTimeoutMs });
    const sym = r.sym;
    const rec: RunRecord = {
      id: this.runs.length,
      args,
      status: r.status,
      value: r.value,
      error: r.error,
      decisions: (sym?.trace ?? []).map(([line, col, pc, , taken]) => [`${line}:${col}:${pc}`, taken === 1]),
      forItem: forItem?.id,
      ms: r.ms,
      sym,
      translators: new Map(),
    };
    this.runs.push(rec);
    if (sym) {
      for (const [line, col, pc, , taken] of sym.trace) this.#noteSite(`${line}:${col}:${pc}`, line, col, taken === 1);
      for (const ev of sym.events) {
        // line 0: raised outside the bundle (e.g. while encoding the result)
        if (ev.line > 0) this.#noteEvent(ev.kind, ev.detail, ev.line, ev.col, ev.count);
      }
    }
    this.#addToTree(rec);
    if (forItem) forItem.status = this.#reached(rec, forItem) ? "seen" : "diverged";
    this.#noteFinding(rec);
    return rec;
  }

  #noteSite(site: string, line: number, col: number, taken: boolean): void {
    let s = this.sites.get(site);
    if (!s) {
      s = { site, bundle: { line, col }, source: this.toSource(line, col), covered: [false, false] };
      this.sites.set(site, s);
    }
    s.covered[taken ? 1 : 0] = true;
  }

  #noteEvent(kind: string, detail: string, line: number, col: number, count: number): void {
    const key = `${kind}|${detail}|${line}:${col}`;
    const e = this.events.get(key);
    if (e) e.count += count;
    else this.events.set(key, { kind, detail, source: this.toSource(line, col), count });
  }

  #addToTree(rec: RunRecord): void {
    let node = this.#root;
    rec.decisions.forEach(([site, taken], depth) => {
      if (node.site && node.site !== site) this.nondeterministic++;
      node.site ??= site;
      const d = taken ? 1 : 0;
      const o = 1 - d;
      node.status[d] = "seen";
      if (node.status[o] === undefined && depth < this.opts.maxDepth) {
        node.status[o] = "open";
        this.items.push({ id: this.items.length, site, dir: !taken, depth, status: "open", fromRun: rec.id, node });
      }
      node.children[d] ??= { children: [undefined, undefined], status: [undefined, undefined] };
      node = node.children[d]!;
    });
  }

  /** did `rec` follow item's prefix and take the flipped side? */
  #reached(rec: RunRecord, item: FrontierItem): boolean {
    const base = this.runs[item.fromRun]!;
    for (let i = 0; i < item.depth; i++) {
      const a = base.decisions[i]!;
      const b = rec.decisions[i];
      if (!b || a[0] !== b[0] || a[1] !== b[1]) return false;
    }
    const at = rec.decisions[item.depth];
    return !!at && at[0] === item.site && at[1] === item.dir;
  }

  #noteFinding(rec: RunRecord): void {
    if (rec.status === "return") return;
    const loc = this.#errorLocation(rec.error?.stack);
    const msg = rec.error?.message?.replace(/-?\d+(\.\d+)?/g, "N");
    const where = loc ? `${loc.file}:${loc.line}:${loc.column}` : "";
    const key = `${rec.status}|${rec.error?.name ?? ""}|${msg ?? ""}|${where}`;
    const f = this.findingsByKey.get(key);
    if (f) {
      f.count++;
      return;
    }
    this.findingsByKey.set(key, {
      id: this.findingsByKey.size,
      key,
      kind: rec.status as Finding["kind"],
      name: rec.error?.name,
      message: rec.error?.message,
      location: loc,
      args: rec.args,
      firstRun: rec.id,
      count: 1,
    });
  }

  #errorLocation(stack?: string): SourceLoc | undefined {
    if (!stack) return undefined;
    for (const m of stack.matchAll(/:(\d+):(\d+)\)?\s*$/gm)) {
      const loc = this.toSource(Number(m[1]), Number(m[2]));
      if (loc) return loc;
    }
    return undefined;
  }

  /** bundle line/col (1-based) -> original TypeScript position */
  toSource(line: number, col: number): SourceLoc | undefined {
    const p = originalPositionFor(this.#map, { line, column: Math.max(0, col - 1) });
    if (!p.source || p.line == null) return undefined;
    return { file: path.resolve(this.#mapDir, p.source), line: p.line, column: (p.column ?? 0) + 1 };
  }

  // ---- solving -----------------------------------------------------------

  #translator(run: RunRecord, sort: NumberSort): SmtTranslator {
    let t = run.translators.get(sort);
    if (!t) {
      t = new SmtTranslator(run.sym!, sort);
      run.translators.set(sort, t);
    }
    return t;
  }

  /** Asks Z3 for an input reaching `item`; returns the new args or null. */
  async solve(item: FrontierItem): Promise<unknown[] | null> {
    const base = this.runs[item.fromRun]!;
    const sym = base.sym;
    if (!sym) {
      item.status = "unsupported";
      return null;
    }
    // bitwise constraints are only tractable as bit-vectors
    const roots = sym.trace.slice(0, item.depth + 1).map((t) => t[3]);
    const sort: NumberSort = this.opts.numberSort === "Int" && usesBitwise(sym, roots) ? "BV" : this.opts.numberSort;
    const tr = this.#translator(base, sort);

    const target = tr.branch(sym.trace[item.depth]![3], item.dir);
    if (!target) {
      item.status = "unsupported";
      return null;
    }
    const prefix: string[] = [];
    for (let i = 0; i < item.depth; i++) {
      const [, , , node, taken] = sym.trace[i]!;
      const c = tr.branch(node, taken === 1);
      if (c) prefix.push(c);
    }
    const allVars = sym.vars.map((v) => smtVarName(v.name));
    const decls = tr.declarations();
    const domains = sym.vars.flatMap((v) => this.#domain(v, tr));

    for (const tier of ["small", "large"] as const) {
      const bounds = sym.vars.flatMap((v) => this.#bounds(v, tr, tier));
      this.solverCalls++;
      let res;
      try {
        res = await this.#solver.check(decls, [...domains, ...bounds, ...prefix, target], allVars);
      } catch (e) {
        item.status = "unsupported";
        this.solverErrors.push(String((e as Error).message));
        return null;
      }
      if (res.status === "sat") {
        const byName = new Map<string, ModelValue>();
        for (const v of sym.vars) {
          const val = res.model.get(smtVarName(v.name));
          if (val !== undefined) byName.set(v.name, val);
        }
        return applyModel(base.args, this.schema, byName);
      }
      if (res.status === "unknown") {
        item.status = "unknown";
        return null;
      }
    }
    item.status = "infeasible";
    return null;
  }

  /** constraints every model must satisfy: literal unions, array lengths */
  #domain(v: SymVar, tr: SmtTranslator): string[] {
    const r = nodeForVar(this.schema, v.name);
    if (!r) return [];
    const name = smtVarName(v.name);
    if (r.path.role === "length" && r.node.kind === "array") {
      return [tr.bound(v.name, r.node.maxLength), tr.numberSort === "BV" ? `(bvsge ${name} (_ bv0 64))` : `(>= ${name} 0)`];
    }
    if (r.path.role !== "value") return [];
    let lits: string[] | undefined;
    if (r.node.kind === "string") lits = r.node.literals?.map(strLit);
    if (r.node.kind === "number" && r.node.literals) {
      // fractional literals have no Int/BV encoding; leave such domains open
      if (tr.numberSort !== "Real" && !r.node.literals.every(Number.isInteger)) return [];
      lits = r.node.literals.map((l) => (tr.numberSort === "BV" ? numBV(l) : numInt(l, tr.numberSort)));
    }
    if (!lits?.length) return [];
    return [`(or ${lits.map((l) => `(= ${name} ${l})`).join(" ")})`];
  }

  /** size limits per solver tier */
  #bounds(v: SymVar, tr: SmtTranslator, tier: "small" | "large"): string[] {
    const name = smtVarName(v.name);
    if (v.kind === SymKind.STR) {
      const t = tier === "small" ? SMALL : LARGE;
      return [`(<= (str.len ${name}) ${t.strLen})`, `(str.in_re ${name} (re.* (re.range "${t.chars[0]}" "${t.chars[1]}")))`];
    }
    if (v.kind === SymKind.NUM) {
      const r = nodeForVar(this.schema, v.name);
      if (r?.path.role === "length") return [];
      return [tr.bound(v.name, tier === "small" ? SMALL.number : this.opts.numberBound)];
    }
    return [];
  }

  #pick(strategy: Strategy): FrontierItem | undefined {
    let best: FrontierItem | undefined;
    const uncovered = (it: FrontierItem) => !this.sites.get(it.site)?.covered[it.dir ? 1 : 0];
    for (const it of this.items) {
      if (it.status !== "open") continue;
      if (!best) {
        best = it;
        continue;
      }
      if (strategy === "dfs") {
        if (it.depth > best.depth || (it.depth === best.depth && it.id > best.id)) best = it;
      } else if (strategy === "bfs") {
        if (it.depth < best.depth) best = it;
      } else {
        const a = uncovered(it);
        const b = uncovered(best);
        if ((a && !b) || (a === b && it.depth < best.depth)) best = it;
      }
    }
    return best;
  }

  /** Explores until the frontier is exhausted or a budget runs out. */
  async explore(o: ExploreOptions = {}): Promise<ExploreReport> {
    const strategy = o.strategy ?? "coverage";
    const maxRuns = o.maxRuns ?? 500;
    const timeMs = o.timeMs ?? 60_000;
    const t0 = performance.now();
    const runs0 = this.runs.length;
    const solver0 = this.solverCalls;
    const findings0 = this.findingsByKey.size;
    let stopped: ExploreReport["stopped"] = "exhausted";

    if (this.runs.length === 0) await this.runInput(defaultArgs(this.schema));
    while (true) {
      if (this.runs.length - runs0 >= maxRuns) {
        stopped = "maxRuns";
        break;
      }
      if (performance.now() - t0 >= timeMs) {
        stopped = "time";
        break;
      }
      const item = this.#pick(strategy);
      if (!item) break;
      const args = await this.solve(item);
      if (args) await this.runInput(args, item);
    }

    return {
      runs: this.runs.length - runs0,
      totalRuns: this.runs.length,
      solverCalls: this.solverCalls - solver0,
      elapsedMs: performance.now() - t0,
      stopped,
      newFindings: [...this.findingsByKey.values()].slice(findings0),
      coverage: this.coverageSummary(),
      frontier: this.frontierSummary(),
    };
  }

  // ---- reporting ---------------------------------------------------------

  findings(): Finding[] {
    return [...this.findingsByKey.values()];
  }

  coverageSummary(): ExploreReport["coverage"] {
    let covered = 0;
    for (const s of this.sites.values()) covered += Number(s.covered[0]) + Number(s.covered[1]);
    return { sites: this.sites.size, sidesCovered: covered, sidesTotal: this.sites.size * 2 };
  }

  frontierSummary(): Record<SideStatus, number> {
    const out: Record<SideStatus, number> = { seen: 0, open: 0, infeasible: 0, unknown: 0, diverged: 0, unsupported: 0 };
    for (const it of this.items) out[it.status]++;
    return out;
  }

  unmodeled(): UnmodeledEvent[] {
    return [...this.events.values()];
  }
}

function numInt(n: number, sort: NumberSort): string {
  if (sort === "Real") return n < 0 ? `(- ${-n}.0)` : `${n}.0`;
  return n < 0 ? `(- ${-n})` : `${n}`;
}

function numBV(n: number): string {
  return n < 0 ? `(bvneg (_ bv${-n} 64))` : `(_ bv${n} 64)`;
}
