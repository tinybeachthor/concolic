// A concolic exploration session over one target function.
//
// Loop: run an input in a forked zygote -> read its symbolic branch trace ->
// add it to the execution tree -> pick an unexplored branch side (frontier)
// -> ask Z3 for an input that follows the same prefix and flips that branch
// -> run it -> repeat. Findings (throws, timeouts, crashes) and branch
// coverage are collected along the way.
//
// Steering (for an operator or an agent): assumptions on inputs, mocked
// dependencies, a focus range that drives the directed strategy, exploring
// one chosen frontier item, triaging findings, explaining paths and
// exporting findings as vitest tests.
import { originalPositionFor, TraceMap } from "@jridgewell/trace-mapping";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  bundleTarget,
  defaultArgs,
  extractMockSchema,
  extractSchema,
  isUndefinedMarker,
  sourceLine,
  staticBranches,
  type StaticBranch,
  type TargetSchema,
} from "../../frontend/src/index.ts";
import { AssumptionError, compileAssumption, type AssumptionVar, type CompiledAssumption } from "./assume.ts";
import { applyModel, nodeForVar, type RunInput } from "./inputs.ts";
import { prettyBranch } from "./pretty.ts";
import { Solver, type ModelValue } from "./solver.ts";
import { SmtTranslator, smtVarName, strLit, SymKind, usesBitwise, type NumberSort, type SymTrace } from "./sym.ts";
import { ZygotePool, type RunResult, type RunStatus } from "./zygote.ts";

export type Strategy = "coverage" | "directed" | "dfs" | "bfs";

export interface SessionOptions {
  file: string;
  exportName: string;
  tsconfig?: string;
  outDir?: string;
  /** where triage decisions are kept (default <cwd>/.concolic/ledger) */
  ledgerDir?: string;
  /** how numbers are modeled; Int is exact for integer-valued code */
  numberSort?: NumberSort;
  /** numeric inputs are kept within [-bound, bound] */
  numberBound?: number;
  /** upper bound for symbolic array lengths */
  maxArrayLength?: number;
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
  /** assumptions that were active when the item was found infeasible/unknown */
  blockedBy?: number[];
}

export interface RunRecord {
  id: number;
  input: RunInput;
  /** shorthand for input.args */
  args: unknown[];
  status: RunStatus;
  value?: unknown;
  error?: RunResult["error"];
  /** branch decisions; sites are keyed by TypeScript location */
  decisions: [site: string, taken: boolean][];
  /** frontier item this run was solved for */
  forItem?: number;
  ms: number;
  /** SMT translators by number encoding, created on demand */
  translators: Map<NumberSort, SmtTranslator>;
  sym?: SymTrace;
}

export type TriageStatus = "new" | "bug" | "expected" | "ignored";

export interface Finding {
  id: number;
  key: string;
  kind: Exclude<RunStatus, "return">;
  name?: string;
  message?: string;
  location?: SourceLoc;
  input: RunInput;
  /** shorthand for input.args */
  args: unknown[];
  /** run that first hit it in this session, or -1 if only in the ledger */
  firstRun: number;
  count: number;
  triage: TriageStatus;
  note?: string;
}

export interface SiteInfo {
  site: string;
  source?: SourceLoc;
  covered: [boolean, boolean];
}

export interface UnmodeledEvent {
  kind: string;
  detail: string;
  source?: SourceLoc;
  count: number;
}

export interface Focus {
  file: string;
  startLine: number;
  endLine: number;
}

export interface ExploreOptions {
  /** default: "directed" with a focus, else "coverage" */
  strategy?: Strategy;
  maxRuns?: number;
  timeMs?: number;
}

export interface FocusReport {
  focus: Focus;
  branches: number;
  reached: number;
  fullyCovered: number;
}

export interface ExploreReport {
  runs: number;
  totalRuns: number;
  solverCalls: number;
  elapsedMs: number;
  stopped: "exhausted" | "maxRuns" | "time";
  /** findings first hit during this call, minus ones triaged expected/ignored */
  newFindings: Finding[];
  coverage: { sites: number; sidesCovered: number; sidesTotal: number };
  frontier: Record<SideStatus, number>;
  focus?: FocusReport;
}

export interface FrontierView {
  id: number;
  status: SideStatus;
  location?: SourceLoc;
  snippet: string;
  /** the condition the item wants to make hold, as source-like text */
  want: string;
  depth: number;
  fromRun: number;
}

export interface BranchCoverage extends StaticBranch {
  reached: boolean;
  /** condition sides seen true / false on these lines */
  sides: [boolean, boolean];
}

export interface ExplainStep {
  location?: SourceLoc;
  snippet: string;
  condition: string;
}

export interface Explanation {
  run: number;
  input: RunInput;
  status: RunStatus;
  value?: unknown;
  error?: RunResult["error"];
  steps: ExplainStep[];
}

export interface Assumption {
  id: number;
  expr: string;
  compiled: CompiledAssumption;
}

interface LedgerEntry {
  key: string;
  triage: TriageStatus;
  note?: string;
  kind: Finding["kind"];
  name?: string;
  message?: string;
  location?: SourceLoc;
  input: RunInput;
}

/** first solver tier: small numbers and short printable strings */
const SMALL = { number: 10_000, strLen: 12, chars: ["\\u{20}", "\\u{7e}"] };
/** second tier (character bounds are SMT-LIB escapes) */
const LARGE = { strLen: 256, chars: ["\\u{0}", "\\u{ffff}"] };

type VarLike = { name: string; kind: number };
type Opts = Required<Omit<SessionOptions, "tsconfig" | "outDir" | "ledgerDir">> & {
  tsconfig?: string;
  outDir?: string;
  ledgerDir: string;
};

export class Session {
  schema: TargetSchema;
  readonly opts: Opts;
  readonly runs: RunRecord[] = [];
  readonly items: FrontierItem[] = [];
  readonly sites = new Map<string, SiteInfo>();
  readonly findingsByKey = new Map<string, Finding>();
  readonly events = new Map<string, UnmodeledEvent>();
  readonly assumptions: Assumption[] = [];
  focus: Focus | undefined;
  solverCalls = 0;
  /** solver errors (malformed queries), most recent last */
  readonly solverErrors: string[] = [];
  nondeterministic = 0;

  #root: TreeNode = { children: [undefined, undefined], status: [undefined, undefined] };
  #pool: ZygotePool;
  #solver: Solver;
  #map: TraceMap;
  #mapDir: string;
  #siteKeys = new Map<string, string>();
  #nextAssumption = 0;

  private constructor(schema: TargetSchema, opts: Opts, pool: ZygotePool, solver: Solver, map: TraceMap, mapDir: string) {
    this.schema = schema;
    this.opts = opts;
    this.#pool = pool;
    this.#solver = solver;
    this.#map = map;
    this.#mapDir = mapDir;
  }

  static async create(o: SessionOptions): Promise<Session> {
    const opts: Opts = {
      file: path.resolve(o.file),
      exportName: o.exportName,
      tsconfig: o.tsconfig,
      outDir: o.outDir,
      ledgerDir: path.resolve(o.ledgerDir ?? path.join(process.cwd(), ".concolic", "ledger")),
      numberSort: o.numberSort ?? "Int",
      numberBound: o.numberBound ?? 2 ** 31,
      maxArrayLength: o.maxArrayLength ?? 6,
      runTimeoutMs: o.runTimeoutMs ?? 2000,
      solverTimeoutMs: o.solverTimeoutMs ?? 5000,
      maxDepth: o.maxDepth ?? 2000,
      poolSize: o.poolSize ?? 1,
    };
    const schema = extractSchema(
      { file: opts.file, exportName: opts.exportName },
      { tsconfig: opts.tsconfig, maxArrayLength: opts.maxArrayLength },
    );
    const { pool, map, mapDir } = await Session.#start(schema, opts);
    const s = new Session(schema, opts, pool, new Solver({ timeoutMs: opts.solverTimeoutMs }), map, mapDir);
    s.#loadLedger();
    return s;
  }

  static async #start(schema: TargetSchema, opts: Opts) {
    const { bundlePath, mapPath } = await bundleTarget(
      { file: schema.file, exportName: schema.exportName },
      { schema, outDir: opts.outDir },
    );
    const map = new TraceMap(JSON.parse(await readFile(mapPath, "utf8")));
    const pool = await ZygotePool.start(bundlePath, opts.poolSize);
    return { pool, map, mapDir: path.dirname(mapPath) };
  }

  async close(): Promise<void> {
    this.#solver.close();
    await this.#pool.close();
  }

  defaultInput(): RunInput {
    return { args: defaultArgs(this.schema), mocks: {} };
  }

  // ---- mocks -------------------------------------------------------------

  /**
   * Replaces `exportName` of `module` (as imported by the target) with a
   * stub whose every call returns a fresh symbolic value of the declared
   * return type. Rebuilds the bundle; the execution tree is kept (sites are
   * keyed by source location).
   */
  async mock(module: string, exportName: string): Promise<void> {
    const ms = extractMockSchema(
      { file: path.resolve(module), exportName },
      { tsconfig: this.opts.tsconfig, maxArrayLength: this.opts.maxArrayLength },
    );
    const current = this.schema.mocks ?? [];
    if (current.some((m) => m.exportName === exportName && m.module !== ms.module)) {
      throw new Error(`a different function named ${exportName} is already mocked`);
    }
    await this.#rebuild({ ...this.schema, mocks: [...current.filter((m) => m.exportName !== exportName), ms] });
  }

  async unmock(exportName: string): Promise<void> {
    await this.#rebuild({ ...this.schema, mocks: (this.schema.mocks ?? []).filter((m) => m.exportName !== exportName) });
  }

  async #rebuild(schema: TargetSchema): Promise<void> {
    const { pool, map, mapDir } = await Session.#start(schema, this.opts);
    await this.#pool.close();
    this.#pool = pool;
    this.#map = map;
    this.#mapDir = mapDir;
    this.#siteKeys.clear();
    this.schema = schema;
    // items that failed under the old bundle may be reachable now
    for (const it of this.items) if (it.status === "diverged" || it.status === "unsupported") it.status = "open";
    // paths cut short by a throw may continue past the (un)mocked call now
    const seen = new Set<string>();
    for (const r of [...this.runs]) {
      if (r.status === "return") continue;
      const key = JSON.stringify(r.input);
      if (seen.has(key)) continue;
      seen.add(key);
      await this.runInput(r.input);
    }
  }

  // ---- assumptions ---------------------------------------------------------

  /**
   * Adds a constraint on inputs (a TypeScript expression over parameter
   * names). Runs a fresh input satisfying all assumptions and returns it;
   * throws if the assumptions are unsatisfiable or malformed.
   */
  async assume(expr: string): Promise<{ assumption: Assumption; seed: RunRecord }> {
    const compiled = compileAssumption(expr, this.schema);
    const a: Assumption = { id: this.#nextAssumption++, expr, compiled };
    this.assumptions.push(a);
    const seed = await this.#solveSeed();
    if (!seed) {
      this.assumptions.pop();
      throw new AssumptionError(`unsatisfiable together with the current assumptions: ${expr}`);
    }
    return { assumption: a, seed: await this.runInput(seed) };
  }

  /** Drops an assumption and reopens frontier items it had blocked. */
  retract(id: number): boolean {
    const i = this.assumptions.findIndex((a) => a.id === id);
    if (i < 0) return false;
    this.assumptions.splice(i, 1);
    for (const it of this.items) {
      if (it.blockedBy?.includes(id)) {
        it.status = "open";
        it.blockedBy = undefined;
      }
    }
    return true;
  }

  // ---- focus ---------------------------------------------------------------

  setFocus(f: Focus | undefined): void {
    this.focus = f && { ...f, file: path.resolve(f.file) };
  }

  // ---- running -----------------------------------------------------------

  /** Runs one concrete input and adds its path to the tree. */
  async runInput(input: RunInput | unknown[], forItem?: FrontierItem): Promise<RunRecord> {
    const inp: RunInput = Array.isArray(input) ? { args: input, mocks: {} } : input;
    const r = await this.#pool.run(inp, { timeoutMs: this.opts.runTimeoutMs });
    const sym = r.sym;
    const rec: RunRecord = {
      id: this.runs.length,
      input: inp,
      args: inp.args,
      status: r.status,
      value: r.value,
      error: r.error,
      decisions: (sym?.trace ?? []).map(([line, col, pc, , taken]) => [this.#siteKey(line, col, pc), taken === 1]),
      forItem: forItem?.id,
      ms: r.ms,
      sym,
      translators: new Map(),
    };
    this.runs.push(rec);
    if (sym) {
      for (const [site, taken] of rec.decisions) this.#noteSite(site, taken);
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

  /** site key from the TypeScript position (stable across rebuilds) */
  #siteKey(line: number, col: number, pc: number): string {
    const raw = `${line}:${col}:${pc}`;
    let k = this.#siteKeys.get(raw);
    if (!k) {
      const src = this.toSource(line, col);
      k = src ? `${src.file}:${src.line}:${src.column}#${pc}` : `bundle:${raw}`;
      this.#siteKeys.set(raw, k);
    }
    return k;
  }

  static #siteSource(site: string): SourceLoc | undefined {
    const m = /^(.*):(\d+):(\d+)#\d+$/.exec(site);
    if (!m || site.startsWith("bundle:")) return undefined;
    return { file: m[1]!, line: Number(m[2]), column: Number(m[3]) };
  }

  #noteSite(site: string, taken: boolean): void {
    let s = this.sites.get(site);
    if (!s) {
      s = { site, source: Session.#siteSource(site), covered: [false, false] };
      this.sites.set(site, s);
    }
    s.covered[taken ? 1 : 0] = true;
  }

  #noteEvent(kind: string, detail: string, line: number, col: number, count: number): void {
    const source = this.toSource(line, col);
    const key = `${kind}|${detail}|${source ? `${source.file}:${source.line}:${source.column}` : `${line}:${col}`}`;
    const e = this.events.get(key);
    if (e) e.count += count;
    else this.events.set(key, { kind, detail, source, count });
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
    const where = loc ? `${path.relative(process.cwd(), loc.file)}:${loc.line}:${loc.column}` : "";
    const key = `${rec.status}|${rec.error?.name ?? ""}|${msg ?? ""}|${where}`;
    const f = this.findingsByKey.get(key);
    if (f) {
      f.count++;
      if (f.firstRun < 0) {
        // known from the ledger, hit again now
        f.firstRun = rec.id;
        f.input = rec.input;
        f.args = rec.args;
      }
      return;
    }
    this.findingsByKey.set(key, {
      id: this.findingsByKey.size,
      key,
      kind: rec.status as Finding["kind"],
      name: rec.error?.name,
      message: rec.error?.message,
      location: loc,
      input: rec.input,
      args: rec.args,
      firstRun: rec.id,
      count: 1,
      triage: "new",
    });
    void this.#saveLedger();
  }

  #errorLocation(stack?: string): SourceLoc | undefined {
    if (!stack) return undefined;
    for (const m of stack.matchAll(/:(\d+):(\d+)\)?\s*$/gm)) {
      const loc = this.toSource(Number(m[1]), Number(m[2]));
      if (loc && !loc.file.endsWith("<harness>")) return loc;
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

  #declare(v: VarLike, sort: NumberSort): string {
    const s = v.kind === SymKind.BOOL ? "Bool" : v.kind === SymKind.STR ? "String" : sort === "BV" ? "(_ BitVec 64)" : sort;
    return `(declare-const ${smtVarName(v.name)} ${s})`;
  }

  static #assumptionVar(v: AssumptionVar): VarLike {
    return { name: v.name, kind: v.kind === "bool" ? SymKind.BOOL : v.kind === "str" ? SymKind.STR : SymKind.NUM };
  }

  /**
   * One query: trace and assumption variables declared; domains, bounds,
   * assumptions and `extra` asserted; small values tried first. Returns the
   * model by variable name, or why there is none.
   */
  async #query(
    traceVars: VarLike[],
    traceDecls: string[],
    sort: NumberSort,
    extra: string[],
  ): Promise<Map<string, ModelValue> | "unsat" | "unknown" | "error"> {
    const declared = new Set(traceVars.map((v) => v.name));
    const vars = [...traceVars];
    const decls = [...traceDecls];
    for (const a of this.assumptions) {
      for (const av of a.compiled.vars) {
        if (declared.has(av.name)) continue;
        declared.add(av.name);
        const v = Session.#assumptionVar(av);
        vars.push(v);
        decls.push(this.#declare(v, sort));
      }
    }
    const domains = vars.flatMap((v) => this.#domain(v, sort));
    const assumed = this.assumptions.map((a) => a.compiled.smt(sort));
    for (const tier of ["small", "large"] as const) {
      const bounds = vars.flatMap((v) => this.#bounds(v, sort, tier));
      this.solverCalls++;
      let res;
      try {
        res = await this.#solver.check(decls, [...domains, ...bounds, ...assumed, ...extra], vars.map((v) => smtVarName(v.name)));
      } catch (e) {
        this.solverErrors.push(String((e as Error).message));
        return "error";
      }
      if (res.status === "sat") {
        const byName = new Map<string, ModelValue>();
        for (const v of vars) {
          const val = res.model.get(smtVarName(v.name));
          if (val !== undefined) byName.set(v.name, val);
        }
        return byName;
      }
      if (res.status === "unknown") return "unknown";
    }
    return "unsat";
  }

  /** an input satisfying the assumptions alone */
  async #solveSeed(): Promise<RunInput | null> {
    if (!this.assumptions.length) return this.defaultInput();
    const r = await this.#query([], [], this.opts.numberSort, []);
    return r instanceof Map ? applyModel(this.defaultInput(), this.schema, r) : null;
  }

  /** Asks Z3 for an input reaching `item`; returns the new input or null. */
  async solve(item: FrontierItem): Promise<RunInput | null> {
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
    const r = await this.#query(sym.vars, tr.declarations(), sort, [...prefix, target]);
    if (r instanceof Map) return applyModel(base.input, this.schema, r);
    item.status = r === "error" ? "unsupported" : r === "unknown" ? "unknown" : "infeasible";
    if (this.assumptions.length && r !== "error") item.blockedBy = this.assumptions.map((a) => a.id);
    return null;
  }

  /** constraints every model must satisfy: literal unions, array lengths */
  #domain(v: VarLike, sort: NumberSort): string[] {
    const r = nodeForVar(this.schema, v.name);
    if (!r) return [];
    const name = smtVarName(v.name);
    if (r.path.role === "length" && r.node.kind === "array") {
      return sort === "BV"
        ? [`(bvsge ${name} (_ bv0 64))`, `(bvsle ${name} ${numBV(r.node.maxLength)})`]
        : [`(>= ${name} ${numInt(0, sort)})`, `(<= ${name} ${numInt(r.node.maxLength, sort)})`];
    }
    if (r.path.role !== "value") return [];
    let lits: string[] | undefined;
    if (r.node.kind === "string") lits = r.node.literals?.map(strLit);
    if (r.node.kind === "number" && r.node.literals) {
      // fractional literals have no Int/BV encoding; leave such domains open
      if (sort !== "Real" && !r.node.literals.every(Number.isInteger)) return [];
      lits = r.node.literals.map((l) => (sort === "BV" ? numBV(l) : numInt(l, sort)));
    }
    if (!lits?.length) return [];
    return [`(or ${lits.map((l) => `(= ${name} ${l})`).join(" ")})`];
  }

  /** size limits per solver tier */
  #bounds(v: VarLike, sort: NumberSort, tier: "small" | "large"): string[] {
    const name = smtVarName(v.name);
    if (v.kind === SymKind.STR) {
      const t = tier === "small" ? SMALL : LARGE;
      return [`(<= (str.len ${name}) ${t.strLen})`, `(str.in_re ${name} (re.* (re.range "${t.chars[0]}" "${t.chars[1]}")))`];
    }
    if (v.kind === SymKind.NUM) {
      if (nodeForVar(this.schema, v.name)?.path.role === "length") return [];
      const b = tier === "small" ? SMALL.number : this.opts.numberBound;
      if (sort === "BV") return [`(and (bvsle ${numBV(-b)} ${name}) (bvsle ${name} ${numBV(b)}))`];
      return [`(and (<= ${numInt(-b, sort)} ${name}) (<= ${name} ${numInt(b, sort)}))`];
    }
    return [];
  }

  // ---- strategies ----------------------------------------------------------

  /** focus lines still worth reaching: branches not covered on both sides */
  #focusTargets(): number[] {
    const f = this.focus;
    if (!f) return [];
    const cov = this.coverage(f.file).filter((b) => b.line >= f.startLine && b.line <= f.endLine);
    const open = cov.filter((b) => !(b.sides[0] && b.sides[1])).map((b) => b.line);
    if (open.length) return open;
    const all: number[] = [];
    for (let l = f.startLine; l <= f.endLine; l++) all.push(l);
    return all;
  }

  #pick(strategy: Strategy): FrontierItem | undefined {
    const uncovered = (it: FrontierItem) => !this.sites.get(it.site)?.covered[it.dir ? 1 : 0];
    let score: (it: FrontierItem) => number[];
    if (strategy === "dfs") score = (it) => [-it.depth, -it.id];
    else if (strategy === "bfs") score = (it) => [it.depth, it.id];
    else if (strategy === "directed" && this.focus) {
      // distance in lines to the nearest not-fully-covered focus branch; a
      // cheap stand-in for control-flow distance
      const f = this.focus;
      const targets = this.#focusTargets();
      score = (it) => {
        const src = this.sites.get(it.site)?.source;
        let dist = 1e6;
        if (src && src.file === f.file) {
          dist = src.line >= f.startLine && src.line <= f.endLine ? 0 : Math.min(...targets.map((t) => Math.abs(t - src.line)));
        }
        return [dist, uncovered(it) ? 0 : 1, it.depth];
      };
    } else score = (it) => [uncovered(it) ? 0 : 1, it.depth];

    let best: FrontierItem | undefined;
    let bestScore: number[] = [];
    for (const it of this.items) {
      if (it.status !== "open") continue;
      const s = score(it);
      if (!best || lexLess(s, bestScore)) {
        best = it;
        bestScore = s;
      }
    }
    return best;
  }

  /** Explores until the frontier is exhausted or a budget runs out. */
  async explore(o: ExploreOptions = {}): Promise<ExploreReport> {
    const strategy = o.strategy ?? (this.focus ? "directed" : "coverage");
    const maxRuns = o.maxRuns ?? 500;
    const timeMs = o.timeMs ?? 60_000;
    const t0 = performance.now();
    const runs0 = this.runs.length;
    const solver0 = this.solverCalls;
    const known = new Set([...this.findingsByKey.values()].filter((f) => f.firstRun >= 0).map((f) => f.key));
    let stopped: ExploreReport["stopped"] = "exhausted";

    if (this.runs.length === 0) await this.runInput((await this.#solveSeed()) ?? this.defaultInput());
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
      const input = await this.solve(item);
      if (input) await this.runInput(input, item);
    }

    return {
      runs: this.runs.length - runs0,
      totalRuns: this.runs.length,
      solverCalls: this.solverCalls - solver0,
      elapsedMs: performance.now() - t0,
      stopped,
      newFindings: [...this.findingsByKey.values()].filter(
        (f) => f.firstRun >= runs0 && !known.has(f.key) && f.triage !== "expected" && f.triage !== "ignored",
      ),
      coverage: this.coverageSummary(),
      frontier: this.frontierSummary(),
      focus: this.focusReport(),
    };
  }

  /** Solves and runs one chosen frontier item. */
  async exploreItem(id: number): Promise<{ item: FrontierItem; run?: RunRecord }> {
    const item = this.items[id];
    if (!item) throw new Error(`no frontier item ${id}`);
    if (item.status !== "open") return { item };
    const input = await this.solve(item);
    return { item, run: input ? await this.runInput(input, item) : undefined };
  }

  // ---- findings ledger -------------------------------------------------------

  findings(filter?: { triage?: TriageStatus }): Finding[] {
    return [...this.findingsByKey.values()].filter((f) => !filter?.triage || f.triage === filter.triage);
  }

  /** Records a decision about a finding; kept in the ledger across sessions. */
  async triage(id: number, triage: TriageStatus, note?: string): Promise<Finding> {
    const f = this.findings().find((x) => x.id === id);
    if (!f) throw new Error(`no finding ${id}`);
    f.triage = triage;
    f.note = note;
    await this.#saveLedger();
    return f;
  }

  ledgerPath(): string {
    const rel = path.relative(process.cwd(), this.opts.file).replace(/[\\/]/g, "__");
    return path.join(this.opts.ledgerDir, `${rel}#${this.opts.exportName}.json`);
  }

  #loadLedger(): void {
    const p = this.ledgerPath();
    if (!existsSync(p)) return;
    try {
      const entries = JSON.parse(readFileSync(p, "utf8")).findings as LedgerEntry[];
      for (const e of entries) {
        this.findingsByKey.set(e.key, {
          id: this.findingsByKey.size,
          key: e.key,
          kind: e.kind,
          name: e.name,
          message: e.message,
          location: e.location,
          input: e.input,
          args: e.input.args,
          firstRun: -1,
          count: 0,
          triage: e.triage,
          note: e.note,
        });
      }
    } catch {
      // a corrupt ledger is ignored; it is rewritten on the next change
    }
  }

  async #saveLedger(): Promise<void> {
    const findings: LedgerEntry[] = this.findings().map((f) => ({
      key: f.key,
      triage: f.triage,
      note: f.note,
      kind: f.kind,
      name: f.name,
      message: f.message,
      location: f.location,
      input: f.input,
    }));
    await mkdir(this.opts.ledgerDir, { recursive: true });
    const target = { file: this.opts.file, exportName: this.opts.exportName };
    await writeFile(this.ledgerPath(), JSON.stringify({ target, findings }, null, 2) + "\n");
  }

  // ---- reporting -----------------------------------------------------------

  coverageSummary(): ExploreReport["coverage"] {
    let covered = 0;
    for (const s of this.sites.values()) covered += Number(s.covered[0]) + Number(s.covered[1]);
    return { sites: this.sites.size, sidesCovered: covered, sidesTotal: this.sites.size * 2 };
  }

  /**
   * Static branch points of `file` (default: the target file) with what runs
   * have reached. Matching is by line: sides are the union over the
   * symbolic branch sites recorded on the branch's lines, so branches on
   * concrete data show as unreached.
   */
  coverage(file?: string): BranchCoverage[] {
    const f = path.resolve(file ?? this.opts.file);
    const byLine = new Map<number, [boolean, boolean]>();
    for (const s of this.sites.values()) {
      if (s.source?.file !== f) continue;
      const cur = byLine.get(s.source.line) ?? [false, false];
      byLine.set(s.source.line, [cur[0] || s.covered[0], cur[1] || s.covered[1]]);
    }
    return staticBranches(f).map((b) => {
      let sides: [boolean, boolean] = [false, false];
      let reached = false;
      for (let l = b.line; l <= b.endLine; l++) {
        const s = byLine.get(l);
        if (!s) continue;
        reached = true;
        sides = [sides[0] || s[0], sides[1] || s[1]];
      }
      return { ...b, reached, sides };
    });
  }

  focusReport(): FocusReport | undefined {
    const f = this.focus;
    if (!f) return undefined;
    const bs = this.coverage(f.file).filter((b) => b.line >= f.startLine && b.line <= f.endLine);
    return {
      focus: f,
      branches: bs.length,
      reached: bs.filter((b) => b.reached).length,
      fullyCovered: bs.filter((b) => b.sides[0] && b.sides[1]).length,
    };
  }

  frontierSummary(): Record<SideStatus, number> {
    const out: Record<SideStatus, number> = { seen: 0, open: 0, infeasible: 0, unknown: 0, diverged: 0, unsupported: 0 };
    for (const it of this.items) out[it.status]++;
    return out;
  }

  /** Frontier items with source location and the condition they want. */
  frontier(filter: { status?: SideStatus; file?: string; startLine?: number; endLine?: number; limit?: number } = {}): FrontierView[] {
    const status = filter.status ?? "open";
    const file = filter.file && path.resolve(filter.file);
    const out: FrontierView[] = [];
    for (const it of this.items) {
      if (it.status !== status) continue;
      const loc = this.sites.get(it.site)?.source;
      if (file && loc?.file !== file) continue;
      if (filter.startLine !== undefined && (!loc || loc.line < filter.startLine)) continue;
      if (filter.endLine !== undefined && (!loc || loc.line > filter.endLine)) continue;
      const base = this.runs[it.fromRun]!;
      const node = base.sym?.trace[it.depth]?.[3];
      out.push({
        id: it.id,
        status: it.status,
        location: loc,
        snippet: loc ? sourceLine(loc.file, loc.line) : "",
        want: base.sym && node !== undefined ? prettyBranch(base.sym, node, it.dir, this.schema) : "?",
        depth: it.depth,
        fromRun: it.fromRun,
      });
      if (filter.limit && out.length >= filter.limit) break;
    }
    return out;
  }

  /** The symbolic branches a run took, in order, as source conditions. */
  explain(runId: number): Explanation {
    const r = this.runs[runId];
    if (!r) throw new Error(`no run ${runId}`);
    const steps: ExplainStep[] = r.decisions.map(([site, taken], i) => {
      const loc = this.sites.get(site)?.source;
      return {
        location: loc,
        snippet: loc ? sourceLine(loc.file, loc.line) : "",
        condition: prettyBranch(r.sym!, r.sym!.trace[i]![3], taken, this.schema),
      };
    });
    return { run: r.id, input: r.input, status: r.status, value: r.value, error: r.error, steps };
  }

  unmodeled(): UnmodeledEvent[] {
    return [...this.events.values()];
  }

  // ---- test export ---------------------------------------------------------

  /**
   * Writes a vitest test that replays a finding's input. The test fails
   * while the bug is present. Default location: .concolic/tests (run with
   * `npx vitest run --dir .concolic/tests`).
   */
  async exportTest(findingId: number, outFile?: string): Promise<{ path: string; code: string }> {
    const f = this.findings().find((x) => x.id === findingId);
    if (!f) throw new Error(`no finding ${findingId}`);
    const out = path.resolve(
      outFile ?? path.join(process.cwd(), ".concolic", "tests", `${this.opts.exportName}.finding${f.id}.test.ts`),
    );
    const rel = (p: string) => {
      const r = path.relative(path.dirname(out), p).replace(/\\/g, "/");
      return r.startsWith(".") ? r : `./${r}`;
    };
    const lines = [
      `// Generated by concolic from finding #${f.id} (${f.kind}${f.name ? `: ${f.name}` : ""}).`,
      `// Replays the input that triggered it; fails until the bug is fixed.`,
      `import { it, vi } from "vitest";`,
    ];
    for (const m of this.schema.mocks ?? []) {
      const calls = f.input.mocks[m.exportName] ?? [];
      const chain = calls.map((v) => `.${m.async ? "mockResolvedValueOnce" : "mockReturnValueOnce"}(${jsLiteral(v)})`).join("");
      lines.push(
        `vi.mock(${JSON.stringify(rel(m.module))}, async (importOriginal) => ({`,
        `  ...(await importOriginal<object>()),`,
        `  ${m.exportName}: vi.fn()${chain},`,
        `}));`,
      );
    }
    const title = `${f.name ?? f.kind}: ${f.message ?? ""}`.trim();
    lines.push(
      `import { ${this.opts.exportName} } from ${JSON.stringify(rel(this.opts.file))};`,
      ``,
      `it(${JSON.stringify(`finding #${f.id} ${title}`)}, async () => {`,
      `  await ${this.opts.exportName}(${f.input.args.map(jsLiteral).join(", ")});`,
      `}${f.kind === "timeout" ? `, ${this.opts.runTimeoutMs * 5}` : ""});`,
      ``,
    );
    const code = lines.join("\n");
    await mkdir(path.dirname(out), { recursive: true });
    await writeFile(out, code);
    return { path: out, code };
  }
}

function lexLess(a: number[], b: number[]): boolean {
  for (let i = 0; i < a.length; i++) {
    if (a[i]! < b[i]!) return true;
    if (a[i]! > b[i]!) return false;
  }
  return false;
}

/** JS source for an input value (the $undefined marker becomes undefined) */
export function jsLiteral(v: unknown): string {
  if (isUndefinedMarker(v) || v === undefined) return "undefined";
  if (Array.isArray(v)) return `[${v.map(jsLiteral).join(", ")}]`;
  if (v !== null && typeof v === "object") {
    const fields = Object.entries(v).map(([k, x]) => `${/^[A-Za-z_$][\w$]*$/.test(k) ? k : JSON.stringify(k)}: ${jsLiteral(x)}`);
    return `{ ${fields.join(", ")} }`;
  }
  if (typeof v === "number" && Object.is(v, -0)) return "-0";
  return JSON.stringify(v);
}

function numInt(n: number, sort: NumberSort): string {
  if (sort === "Real") return n < 0 ? `(- ${-n}.0)` : `${n}.0`;
  return n < 0 ? `(- ${-n})` : `${n}`;
}

function numBV(n: number): string {
  return n < 0 ? `(bvneg (_ bv${-n} 64))` : `(_ bv${n} 64)`;
}
