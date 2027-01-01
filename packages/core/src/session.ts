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
import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  BUILTIN_MOCKS,
  type BundleAgainst,
  bundleReplay,
  bundleTarget,
  callDistances,
  constants,
  type Constant,
  functionAt,
  type FunctionInfo,
  defaultArgs,
  defaultValue,
  extractMockSchema,
  failsMock,
  failsName,
  MAX_SCHEDULE_CHOICES,
  extractSchema,
  hasOpenParts,
  hasTestFacts,
  inferNode,
  outcomeDifference,
  readTestCalls,
  isUndefinedMarker,
  markerOf,
  sourceLine,
  staticBranches,
  refineSchema,
  stripRefinements,
  type SchemaNode,
  staticLoops,
  type TestCondition,
  type TestFacts,
  type StaticBranch,
  type StaticLoop,
  type TargetSchema,
} from "../../frontend/src/index.ts";
import { AssumptionError, compileAssumption, type AssumptionVar, type CompiledAssumption } from "./assume.ts";
import { declaredFor, leftOut, prepareRefinements, type Declared, type SkippedRefinement } from "./declared.ts";
import { applyModel, isScheduleVar, isStructuralVar, nodeForVar, parseVarName, valueOfVar, type RunInput } from "./inputs.ts";
import { findLoops, loopEntries, loopsAt, type LoopAt } from "./loops.ts";
import { metrics, trackSession, untrackSession, writeMetricsFile } from "./metrics.ts";
import { mutate, seededRng, type Dictionary, type MutateContext, type Rng } from "./mutate.ts";
import { openQueryCache, queryKey, type QueryCache } from "./qcache.ts";
import {
  createRef,
  emptyRefineStats,
  meet,
  satisfies,
  type Hint,
  opName,
  PHASES,
  refineSolve,
  refineStatsDelta,
  RoundBudget,
  type Domain,
  type PathAtom,
  type Pin,
  type QueryResult,
  type RefineOutcome,
  type RefineQuery,
  type RefineStats,
  type RefineVar,
  type Selection,
} from "./refine.ts";
import { prettyBranch } from "./pretty.ts";
import { captureTests, projectRoot, seedsOf, type CaptureReport, type TestRunner } from "./capture/index.ts";
import { validValues } from "./jsonschema.ts";
import { regexTestTerm } from "./regex.ts";
import { replayOnNode, type ReplayOutcome } from "./replay.ts";
import { loadValidators, placeAt, VALIDATION_ERRORS, validatorShapes, valueAt, type Validators } from "./validators.ts";
import {
  countSkip,
  MAX_GUESS_SEEDS,
  MAX_MISMATCHES,
  prepareSeeds,
  type CallOutcome,
  type Seed,
  type SeedKind,
  type SeedReport,
} from "./seeds.ts";
import { rangeSuggestions, schemaSuggestions, type Suggestion } from "./suggest.ts";
import { BvUnsupported, checkBv, proveBv } from "./bvenc.ts";
import { createBvSolver, createSolver, type ModelValue, type SmtSolver, type SolverKind, type SolveResult } from "./solver.ts";
import {
  numLit,
  SmtTranslator,
  smtVarName,
  strLit,
  SymKind,
  type SymBranch,
  SymOp,
  toNumber,
  usesBitwise,
  type NumberSort,
  type SymTrace,
  type SymVar,
} from "./sym.ts";
import { ZygotePool, type RunResult, type RunStatus, type Zygote } from "./zygote.ts";
import { Frontier, type SideItems } from "./frontier.ts";

export type Strategy = "coverage" | "directed" | "dfs" | "bfs";

export interface SessionOptions {
  file: string;
  exportName: string;
  tsconfig?: string;
  outDir?: string;
  /** where triage decisions are kept (default <cwd>/.concolic/ledger) */
  ledgerDir?: string;
  /**
   * Call another version of the target beside it, on the same inputs, and
   * report the inputs where their results differ as findings named
   * BehaviorChange (see versions.ts). Such a session keeps no ledger, so that
   * a difference triaged as expected cannot hide a later one, and does not
   * resume runs.
   */
  against?: BundleAgainst;
  /** how numbers are modeled; Int is exact for integer-valued code */
  numberSort?: NumberSort;
  /** numeric inputs are kept within [-bound, bound] */
  numberBound?: number;
  /** upper bound for symbolic array lengths */
  maxArrayLength?: number;
  /**
   * treat refinements declared in the target's types (branded types, template
   * literal types) as preconditions on inputs. Default true.
   */
  typeRefinements?: boolean;
  runTimeoutMs?: number;
  /** per solver check, in ms (default 1000) */
  solverTimeoutMs?: number;
  /**
   * First-pass budget per check, in ms (default 150). Items whose query
   * gives up within it are deferred and retried with larger budgets once no
   * open item is left. 0 solves every item with the full budget at once.
   */
  quickTimeoutMs?: number;
  /**
   * Budget of a deferred item's first retry, in ms (default 300):
   * bit-vector sat answers come well within it, so the full budget, which
   * mostly buys unknowns and unsat proofs, goes to what is left after every
   * other item.
   * 0, or a value not between quickTimeoutMs and solverTimeoutMs, retries
   * with the full budget at once.
   */
  mediumTimeoutMs?: number;
  /** branches deeper than this in a trace are not flipped */
  maxDepth?: number;
  poolSize?: number;
  /**
   * Leave suspended states at symbolic branches and resume solved inputs
   * from the nearest one instead of re-running from the start. "auto"
   * (default) stops doing so once resumed runs are not faster than fresh ones.
   */
  resume?: boolean | "auto";
  /** symbolic branches between checkpoints of one run */
  checkpointInterval?: number;
  checkpointsPerRun?: number;
  /** live suspended states kept; least recently used are dropped */
  maxStates?: number;
  /** fraction of resumed runs re-run from the start and compared (0..1) */
  verifyResumes?: number;
  /** replay each new finding on Node (V8) and record whether it reproduces */
  replayOnV8?: boolean;
  replayTimeoutMs?: number;
  /**
   * frontier items solved and run at once (default 1); "auto": one per core
   * but one, at most 8. Several workers turn resuming off.
   */
  workers?: number | "auto";
  /** drop path constraints unrelated to the branch being flipped (default true) */
  slice?: boolean;
  /**
   * pin variables to their run values when that makes a query easier
   * (default true; see #plan)
   */
  concretize?: boolean;
  /** name assertions and learn from unsat cores (default true) */
  unsatCores?: boolean;
  /**
   * when a query is unsat or gives up, run a model of the flipped branch
   * alone, once per branch side (default true)
   */
  optimistic?: boolean;
  /**
   * When the full query fails, ask without the conditions of the loops on the
   * path (loops.ts). Off by default: on the benchmarks it added no coverage
   * or findings, and stopping at the plateau the config loader lost sides.
   */
  loopFree?: boolean;
  /**
   * Solve as bit-vectors (bounded strings as arrays of code units; see
   * bvenc.ts), with a tiny tier first (strings of at most 4 units, arrays of
   * at most 3 elements); the large tier's strings start at 24 units. What is
   * unsat within these bounds is proven for every length by an open-tail
   * encoding, or searched by the string theory without them; the string
   * theory also takes what the encoding does not cover. Default true;
   * CONCOLIC_BV=0 turns it off.
   */
  bv?: boolean;
  /**
   * give the bit-vector encoding the variable ranges the refinement pass
   * infers from the path. Default true.
   */
  refineHints?: boolean;
  /**
   * answer what refinement domains can before the solver, and give it only
   * the rest (see refine.ts; default true)
   */
  refine?: boolean;
  /**
   * lazy solver rounds before the full query (default 0: none). A round can
   * answer a query and still cost more than the full query would have.
   */
  refineRounds?: number;
  /** recent solver models tried as candidate answers (default 8) */
  refineCandidates?: number;
  /**
   * when a query gives up, search for a model by branch distance over the
   * path's conditions (search.ts): "on" runs what it finds, "measure" only
   * counts it (solverStats.refine.search), "off" skips it. Default "on";
   * CONCOLIC_SEARCH sets it.
   */
  search?: "off" | "measure" | "on";
  /** time limit of one such search (default 20 ms) */
  searchMs?: number;
  /**
   * once coverage stops growing, try first the items of runs that went
   * somewhere new where no input is in sight (branches on concrete values, as
   * in a parser over token kinds), and of runs solved from those. It reorders
   * items of equal worth in the coverage strategy; where those branches never
   * differ between runs it changes nothing. Default true.
   */
  shapeGuidance?: boolean;
  /**
   * once solving alone stalls, also run random changes of earlier inputs
   * between solver items, and keep those that execute a branch side no run has
   * (on input data or not) or hit a new finding (see mutate.ts). Exploration
   * then goes on for as long as they keep finding things. Default true.
   */
  mutate?: boolean;
  /**
   * Calls of mocked async functions settle when the microtasks run out, and
   * which goes first - those calls in call order, then the next timer - is an
   * input (mock.$order#c, see ORDER_MOCK): races between them are explored.
   * False settles each call at once, in call order. Default true.
   */
  interleave?: boolean;
  /**
   * Async callbacks the target is given may fail, and promise parameters may
   * reject: whether they do is an input (mock.<name>$fails#k, see failsMock).
   * Default false: most targets do not handle those, and exploring them
   * reports the same unhandled failure at every call.
   */
  asyncFailures?: boolean;
  /** seed of the mutator (default 1) */
  mutateSeed?: number;
  /** cache solver answers and unsat cores (default true) */
  cache?: boolean;
  /**
   * where the cache file lives; default: .concolic/cache next to the default
   * ledger, or <ledgerDir>/cache for an explicit ledgerDir
   */
  cacheDir?: string;
  /**
   * Use the validation schemas (zod and similar) that describe parameters:
   * their shapes for any/unknown parameters, accepted seed inputs, and
   * rejections as expected throws. Loading them imports their modules on
   * Node. Default true.
   */
  validators?: boolean;
  /**
   * Prometheus exposition text of all metrics is written here when explore()
   * ends (default: $CONCOLIC_METRICS_FILE)
   */
  metricsFile?: string;
}

export type SolveOutcome = "sat" | "unsat" | "unknown" | "error";

/** attempts to answer a query without the loops on its path */
export interface LoopFreeStats {
  tried: number;
  /** models run */
  sat: number;
  /** runs of those models that took the wanted side */
  reached: number;
  /** items the full query had left open, proven infeasible */
  proofs: number;
}

/** solver use (one entry per check on one tier) */
export interface SolverStats {
  calls: number;
  ms: number;
  byOutcome: Record<SolveOutcome, { n: number; ms: number }>;
  /** checks by what was asked: a tier, "unbounded", "prove" or "lift" */
  byTier: Record<string, { n: number; ms: number; sat: number }>;
  /** queries answered without a solver (lift: a core already known not to lift) */
  cacheHits: { exact: number; core: number; lift: number };
  /** checks of bit-vector cores without size bounds (also counted in calls) */
  lifts: { n: number; proven: number; ms: number };
  /** open-tail checks for strings of every length (also counted in calls) */
  proofs: { n: number; proven: number; ms: number };
  /** queries sent with variables pinned to their current values */
  concretized: number;
  /** items deferred by the first pass (gave up within its budget) */
  deferred: number;
  /** deferred items deferred again by the medium budget */
  deferredAgain: number;
  /** runs of a model of the flipped branch alone (the full query failed) */
  optimistic: number;
  /** queries without the loops' conditions (the full query failed) */
  loopFree: LoopFreeStats;
  /** path constraints per query before slicing, after it, and as sent after refinement (sums) */
  assertsFull: number;
  assertsSliced: number;
  assertsRefined: number;
  refine: RefineStats;
}

function emptySolverStats(): SolverStats {
  return {
    calls: 0,
    ms: 0,
    byOutcome: { sat: { n: 0, ms: 0 }, unsat: { n: 0, ms: 0 }, unknown: { n: 0, ms: 0 }, error: { n: 0, ms: 0 } },
    byTier: {},
    cacheHits: { exact: 0, core: 0, lift: 0 },
    lifts: { n: 0, proven: 0, ms: 0 },
    proofs: { n: 0, proven: 0, ms: 0 },
    concretized: 0,
    deferred: 0,
    deferredAgain: 0,
    optimistic: 0,
    loopFree: { tried: 0, sat: 0, reached: 0, proofs: 0 },
    assertsFull: 0,
    assertsSliced: 0,
    assertsRefined: 0,
    refine: emptyRefineStats(),
  };
}

/** a - b, field by field */
function statsDelta(a: SolverStats, b: SolverStats): SolverStats {
  const out = emptySolverStats();
  out.calls = a.calls - b.calls;
  out.ms = a.ms - b.ms;
  for (const k of Object.keys(out.byOutcome) as SolveOutcome[]) {
    out.byOutcome[k] = { n: a.byOutcome[k].n - b.byOutcome[k].n, ms: a.byOutcome[k].ms - b.byOutcome[k].ms };
  }
  for (const [k, v] of Object.entries(a.byTier)) {
    const w = b.byTier[k] ?? { n: 0, ms: 0, sat: 0 };
    if (v.n !== w.n) out.byTier[k] = { n: v.n - w.n, ms: v.ms - w.ms, sat: v.sat - w.sat };
  }
  out.cacheHits = {
    exact: a.cacheHits.exact - b.cacheHits.exact,
    core: a.cacheHits.core - b.cacheHits.core,
    lift: a.cacheHits.lift - b.cacheHits.lift,
  };
  out.lifts = { n: a.lifts.n - b.lifts.n, proven: a.lifts.proven - b.lifts.proven, ms: a.lifts.ms - b.lifts.ms };
  out.proofs = { n: a.proofs.n - b.proofs.n, proven: a.proofs.proven - b.proofs.proven, ms: a.proofs.ms - b.proofs.ms };
  out.concretized = a.concretized - b.concretized;
  out.deferred = a.deferred - b.deferred;
  out.deferredAgain = a.deferredAgain - b.deferredAgain;
  out.optimistic = a.optimistic - b.optimistic;
  for (const k of Object.keys(out.loopFree) as (keyof LoopFreeStats)[]) out.loopFree[k] = a.loopFree[k] - b.loopFree[k];
  out.assertsFull = a.assertsFull - b.assertsFull;
  out.assertsSliced = a.assertsSliced - b.assertsSliced;
  out.assertsRefined = a.assertsRefined - b.assertsRefined;
  out.refine = refineStatsDelta(a.refine, b.refine);
  return out;
}

/**
 * Result of replaying a finding's input on Node (V8):
 *   confirmed        same failure
 *   message-differs  same error type, different message (e.g. shim formatting)
 *   divergent        V8 does not fail this way: an engine or shim artifact
 *   error            the replay itself failed
 */
export type V8Verdict = "confirmed" | "message-differs" | "divergent" | "error";

export interface V8Check {
  verdict: V8Verdict;
  status: RunStatus | "error";
  name?: string;
  message?: string;
  detail?: string;
  /** a session `against` another version: what each version came to on Node */
  change?: { head: string; base: string };
  ms: number;
}

export interface ResumeStats {
  /** false once auto mode found resuming not worth it */
  active: boolean;
  /** mean run time of fresh and resumed runs (ms) */
  freshMs: number;
  resumedMs: number;
  checkpoints: number;
  liveStates: number;
  resumed: number;
  /** resume query unsat with pins: re-run from the start instead */
  fallbacks: number;
  /** state gone or re-concretization failed */
  errors: number;
  verified: number;
  /** resumed run differed from a re-run of the same input */
  mismatches: number;
}

interface StateRef {
  id: number;
  zygote: Zygote;
  /** run that left the state */
  run: number;
  depth: number;
  node: TreeNode;
  lastUsed: number;
}

export interface SourceLoc {
  file: string;
  line: number;
  column: number;
}

/** Status of one side of a branch in the execution tree. */
/**
 * "deferred": a short budget did not settle the query; it is retried with a
 * larger one (see FrontierItem.rung) once no open item is left.
 */
export type SideStatus = "seen" | "open" | "deferred" | "infeasible" | "unknown" | "diverged" | "unsupported";

interface TreeNode {
  /** branch site reached after this prefix */
  site?: string;
  children: [TreeNode | undefined, TreeNode | undefined];
  status: [SideStatus | undefined, SideStatus | undefined];
  parent?: TreeNode;
  /** number of decisions before this node */
  depth: number;
  /** suspended state taken just before this node's branch */
  state?: StateRef;
  /** frontier item per side, and how often a diverged side was retried */
  items?: [FrontierItem | undefined, FrontierItem | undefined];
  retries?: [number, number];
  /**
   * nodes for the same prefix whose next branch is another site (runs with
   * different inputs concretized, or nondeterministic targets); on the first
   * node of a prefix only
   */
  alts?: Map<string, TreeNode>;
}

/** how many generations after a new shape a run's items still go first */
const MAX_SHAPE_DISTANCE = 3;

/** a diverged side is retried from later runs reaching it this many times */
const MAX_SIDE_RETRIES = 2;

export interface FrontierItem {
  id: number;
  site: string;
  /** branch condition value this item tries to reach */
  dir: boolean;
  depth: number;
  status: SideStatus;
  /**
   * while deferred: 2 if the medium budget gave up too, so only the full one
   * is left; otherwise unset
   */
  rung?: 2;
  /** run whose path prefix this item extends */
  fromRun: number;
  /** tree node of the branch (decision `depth`) */
  node: TreeNode;
  /** assumptions that were active when the item was found infeasible/unknown */
  blockedBy?: number[];
}

/**
 * A frontier item. Its status is kept in the frontier's index (see
 * frontier.ts), so it is an accessor: changing it moves the item there.
 */
class Item implements FrontierItem {
  readonly id: number;
  readonly site: string;
  readonly dir: boolean;
  readonly depth: number;
  readonly fromRun: number;
  readonly node: TreeNode;
  readonly side: SideItems<Item>;
  rung?: 2;
  blockedBy?: number[];
  #status: SideStatus = "open";

  constructor(id: number, side: SideItems<Item>, depth: number, fromRun: number, node: TreeNode) {
    this.id = id;
    this.site = side.site;
    this.dir = side.dir;
    this.depth = depth;
    this.fromRun = fromRun;
    this.node = node;
    this.side = side;
    side.move(this, undefined, "open");
  }

  get status(): SideStatus {
    return this.#status;
  }

  set status(to: SideStatus) {
    if (to === this.#status) return;
    this.side.move(this, this.#status, to);
    this.#status = to;
  }
}

export interface RunRecord {
  id: number;
  input: RunInput;
  /** shorthand for input.args */
  args: unknown[];
  status: RunStatus;
  value?: unknown;
  error?: RunResult["error"];
  /** a promise rejected and nothing handled it */
  unhandled?: boolean;
  /** branch decisions; sites are keyed by TypeScript location */
  decisions: [site: string, taken: boolean][];
  /** frontier item this run was solved for */
  forItem?: number;
  /** where the input came from, if it was a seed */
  seed?: { kind: SeedKind; source: string; file?: string };
  /** state it was resumed from */
  resumedFrom?: number;
  /** facts from the shims (env: keys read, in order) */
  notes?: Record<string, unknown[]>;
  ms: number;
  /** when the run finished, in ms since the session was created */
  t: number;
  /** solver time of the session's checks until then, in ms */
  solverMs: number;
  /** SMT translators by number encoding, created on demand */
  translators: Map<NumberSort, SmtTranslator>;
  sym?: SymTrace;
  /**
   * runs solved one after another since a run with a new shape (see
   * SymTrace.shape): 0 had one itself, MAX_SHAPE_DISTANCE is that or further
   */
  shapeDistance: number;
  /** branch sides (see SymTrace.cov) no earlier run had executed */
  newEdges: number;
}

export type TriageStatus = "new" | "bug" | "expected" | "ignored";

export interface Finding {
  id: number;
  key: string;
  kind: Exclude<RunStatus, "return">;
  name?: string;
  message?: string;
  location?: SourceLoc;
  /** the failure is a promise rejected and nothing handled it */
  unhandled?: boolean;
  input: RunInput;
  /** shorthand for input.args */
  args: unknown[];
  /** run that first hit it in this session, or -1 if only in the ledger */
  firstRun: number;
  count: number;
  triage: TriageStatus;
  note?: string;
  /**
   * set while triage is "expected" because a test asserts this throw or a
   * schema rejects the input: derived again in each session, not a decision
   */
  expectedBy?: string;
  /** replay on Node (V8) */
  v8?: V8Check;
  /** process.env keys the run read, in the order of env()#k */
  envKeys?: string[];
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
  /**
   * "plateau": also stop once `plateauRuns` runs in a row added no branch
   * side and no finding, and no uncovered side has an item left that is not
   * capped (see sideAttempts); or after four times as many runs, or ten
   * times as many frontier items tried (a failed item costs solver time but
   * adds no run), without progress regardless. With mutation, the first such
   * point starts it, and exploration stops once its mutants find nothing more
   * either. Default "budget".
   */
  stopWhen?: "budget" | "plateau";
  /** default 50 */
  plateauRuns?: number;
  /** never solve for branch sides that are already covered (default false) */
  skipCovered?: boolean;
  /**
   * retry deferred items with the full solver budget once no open item is
   * left (default true); false leaves them deferred, for tight budgets
   */
  hardPass?: boolean;
  /**
   * Stop the hard pass for the rest of the call after this many items in a
   * row, solved on a larger budget than the first pass's (deferred ones
   * retried, and open ones once the search has stalled), were still unsolved:
   * neither reached by a run nor proven infeasible. Default 30; Infinity
   * never stops (env CONCOLIC_HARD_PATIENCE=off). On the benchmarks the
   * loops that do not pay stop early (loadPort 55 of 55 and
   * roundTripSetCookie 138 of 138 retried items stayed unsolved) and 20 is
   * already too few for parseSetCookieTarget, which loses sides.
   */
  hardPassPatience?: number;
}

/** see ExploreOptions.hardPassPatience */
const HARD_PASS_PATIENCE = 30;

/** failed attempts (infeasible, unknown, diverged) after which a side ranks last */
const SIDE_ATTEMPTS = 4;

export interface MutationStats {
  /** mutated inputs run */
  run: number;
  /** of those, run again traced: they did something new */
  kept: number;
  /** branch sides (see SymTrace.cov) all runs have executed so far */
  edges: number;
}

/** mutated inputs in one round, and per seed within it */
const MUTANTS_PER_ROUND = 32;
const MUTANTS_PER_SEED = 8;
/** a seed's weight halves after this many mutants of it */
const SEED_HALF_LIFE = 32;
/** solver items between rounds: at first, at least, at most */
const ITEMS_PER_ROUND = 16;
const MIN_ITEMS_PER_ROUND = 2;
const MAX_ITEMS_PER_ROUND = 256;
/**
 * Mutants without a find after which mutation stops putting off the end, per
 * run of `plateauRuns`: while none of the call's mutants has found anything,
 * and once one has. On 23 benchmark targets, three seeds each, mutation found
 * its first new branch side within 12 mutants or not at all in 3000.
 */
const DRY_BEFORE_A_FIND = 1;
const DRY_AFTER_A_FIND = 5;
/** hung mutants after which a round ends: each costs a whole run timeout */
const MAX_HUNG_MUTANTS = 3;
/** constants this many lines from an untaken branch side count as near it */
const NEAR_LINES = 3;

/** solver time spent on one branch side (see Session#sideCosts) */
export interface SideCost {
  site: string;
  dir: boolean;
  source?: SourceLoc;
  /** has any run taken this side */
  covered: boolean;
  /** frontier items for the side, by the status each ended in */
  items: number;
  statuses: Partial<Record<SideStatus, number>>;
  ms: number;
  calls: number;
  /** the part of ms that gave no model: unsat, unknown, errors, proofs, lifts */
  noMs: number;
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
  /** time spent executing runs (host fork to exit) */
  runMs: number;
  resume?: ResumeStats;
  stopped: "exhausted" | "maxRuns" | "time" | "plateau";
  /** findings first hit during this call, minus ones triaged expected/ignored
      and ones V8 replay showed to be engine artifacts */
  newFindings: Finding[];
  /** new findings that did not reproduce on V8 */
  engineDivergent: Finding[];
  /** solver use during this call */
  solver: SolverStats;
  coverage: {
    sites: number;
    sidesCovered: number;
    sidesTotal: number;
    /** branches in the models of natives (host/models.js), at the call sites of
     *  the natives: counted apart, so the numbers above are the target's */
    models?: { sites: number; sidesCovered: number; sidesTotal: number };
  };
  /** with mutation: what this call's mutated inputs did */
  mutation?: MutationStats;
  frontier: Record<SideStatus, number>;
  focus?: FocusReport;
  /** present once the session has run seeds */
  seeds?: SeedReport;
}

export interface AddSeedsReport {
  /** seeds run by this call */
  run: number;
  skipped: Record<string, number>;
  /** findings first hit by these seeds that are not expected or ignored */
  newFindings: Finding[];
  engineDivergent: Finding[];
  /** totals of the session so far */
  seeds: SeedReport;
}

export interface SeedFromTestsOptions {
  /** the project whose tests to run (default: see projectRoot) */
  root?: string;
  /** only this runner (default: every one the project uses) */
  runner?: TestRunner;
  /** per runner, default 60000 */
  timeoutMs?: number;
  /** extra Node arguments for node:test */
  nodeArgs?: string[];
  /** seed from the calls to another function, matched by argument position */
  from?: { file: string; exportName: string };
  /** calls already captured (see captureTests) instead of running the tests */
  capture?: CaptureReport;
}

export interface TestSeedsReport extends AddSeedsReport {
  capture: {
    runners: TestRunner[];
    tests: CaptureReport["tests"];
    testFiles: string[];
    /** calls of passing tests */
    calls: number;
    errors: string[];
    ms: number;
  };
}

export interface AddSeedsOptions {
  /** parameter shapes from other sources, per parameter, highest precedence first */
  shapes?: (SchemaNode | undefined)[][];
  /** seeds the source already left out, by reason */
  skipped?: Record<string, number>;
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
  unhandled?: boolean;
  input: RunInput;
  v8?: V8Check;
  envKeys?: string[];
}

const SHIMS_DIR = fileURLToPath(new URL("../../frontend/shims/", import.meta.url));

/** fresh runs auto mode measures before it starts resuming */
const AUTO_FRESH_SAMPLES = 3;
/** after that, every n-th resumable item still runs fresh, as a sample */
const AUTO_PROBE_EVERY = 5;

/**
 * tier before the first, bit-vectors only: small scope first (most branches
 * are reachable with tiny inputs, and those queries are the cheapest)
 */
const TINY = { strLen: 4, arrayLen: 3 };
/** attempts without the loops per branch side */
const LOOP_TRIES = 2;
/**
 * budgets for checking a bit-vector unsat core without size bounds: Z3
 * proves one almost at once or not at all, cvc5 often needs longer
 */
const LIFT_MS = { z3: 25, cvc5: 100 };

/** the middle budget, or 0 where it would not lie between the other two */
function mediumBudget(o: SessionOptions): number {
  const full = o.solverTimeoutMs ?? 1000;
  const quick = Math.min(o.quickTimeoutMs ?? 150, full);
  const medium = o.mediumTimeoutMs ?? 300;
  return quick > 0 && medium > quick && medium < full ? medium : 0;
}

/** longest string a seed widens the bit-vector tiers to */
const SEED_STR_LEN = 64;
/** first solver tier: small numbers and short printable strings */
const SMALL = { number: 10_000, strLen: 12, chars: ["\\u{20}", "\\u{7e}"] };
/** Date times in the first two tiers: about 1843 to 2103 */
const SMALL_TIME = { lo: -4e12, hi: 4.2e12 };
/**
 * second tier (character bounds are SMT-LIB escapes). As bit-vectors strings
 * start shorter, since solver time grows with them: bvStrLen units, or
 * bvStrSpare beyond a length the path demands (starting at 32, 40 or 48 units
 * cost more time and reached no more branches). Being unsat within these
 * bounds proves nothing about longer strings (see #query).
 */
const LARGE = { strLen: 256, bvStrLen: 24, bvStrSpare: 16, chars: ["\\u{0}", "\\u{ffff}"] };
/** budget of an open-tail proof: one is found quickly or hardly at all */
const PROVE_MS = 100;

/** the large tier's bound on a string variable encoded as bit-vectors */
function largeLength(name: string, narrowed: Hint[]): number {
  const demanded = Math.max(0, ...narrowed.filter((h) => h.kind === "len" && h.name === name).map((h) => h.lo));
  return Math.min(LARGE.strLen, Math.max(LARGE.bvStrLen, demanded + LARGE.bvStrSpare));
}

type VarLike = { name: string; kind: number };
/** "scope": unsat within size bounds only, which is not a proof */
/**
 * "quick": first pass (short budget, small tier); "medium": a deferred item's
 * first retry (every tier, middle budget); "full": every tier, full budget
 */
type SolveMode = "quick" | "medium" | "full";
/** which retry a deferred item is waiting for (see FrontierItem.rung) */
type Rung = 1 | 2;
/** size limits of one solver check: tiny and small as bit-vectors, large as strings */
type Tier = "tiny" | "small" | "large";
type Plan = { input: RunInput; resume?: ResumePlan; optimistic?: boolean; loopFree?: boolean };
type ResumePlan = { state: StateRef; vars: Record<string, unknown> };
type Opts = Required<Omit<SessionOptions, "tsconfig" | "outDir" | "ledgerDir" | "metricsFile" | "workers" | "against">> & {
  workers: number;
  against?: BundleAgainst;
  metricsFile?: string;
  tsconfig?: string;
  outDir?: string;
  ledgerDir: string;
};

/** a site in a model of a native (pcs from 0x80000000: see sym_record_branch) */
export function isModelSite(site: string): boolean {
  return Number(site.slice(site.lastIndexOf("#") + 1)) >= 0x80000000;
}

export class Session {
  schema: TargetSchema;
  readonly opts: Opts;
  readonly runs: RunRecord[] = [];
  readonly items: FrontierItem[] = [];
  /** the items by branch side and status (see frontier.ts) */
  readonly #frontier = new Frontier<Item>();
  /**
   * Solver time spent for each frontier item (by id): every check made while
   * planning it, lifts and proofs included. Checks outside a plan (the seed
   * query, relaxing a focus) are not charged. Used to find how much solver
   * time goes to sides that stay uncovered (plans/abstract-execution.md,
   * phase 0).
   */
  /** explore calls whose hard pass was stopped for lack of success (hardPassPatience) */
  hardPassStopped = 0;
  /** items the quick budget gave up on, by id (to see what their retries cost and found) */
  readonly everDeferred = new Set<number>();
  readonly itemCosts = new Map<number, { ms: number; calls: number; noMs: number }>();
  readonly #untranslatable = new Set<string>();
  /** the item being planned, for whichever async chain asks */
  readonly #charge = new AsyncLocalStorage<FrontierItem>();
  readonly sites = new Map<string, SiteInfo>();
  readonly findingsByKey = new Map<string, Finding>();
  readonly events = new Map<string, UnmodeledEvent>();
  readonly assumptions: Assumption[] = [];
  focus: Focus | undefined;
  solverCalls = 0;
  readonly solverStats: SolverStats = emptySolverStats();
  /** "file#export", the label of this session's metrics */
  readonly target: string;
  /** solver errors (malformed queries), most recent last */
  readonly solverErrors: string[] = [];
  nondeterministic = 0;
  readonly resumeStats: ResumeStats = {
    active: true,
    freshMs: 0,
    resumedMs: 0,
    checkpoints: 0,
    liveStates: 0,
    resumed: 0,
    fallbacks: 0,
    errors: 0,
    verified: 0,
    mismatches: 0,
  };
  #freshRuns = 0;
  #autoTick = 0;
  /** inputs whose resumed run differed from a re-run (see verifyResumes) */
  readonly resumeMismatches: { input: RunInput; state: number; resumed: string; rerun: string }[] = [];
  /** messages of failed resumes (the runs were redone from the start) */
  readonly resumeErrors: string[] = [];
  runMs = 0;

  #root: TreeNode = { children: [undefined, undefined], status: [undefined, undefined], depth: 0 };
  #replayBundle: Promise<string> | undefined;
  #replayBaseBundle: Promise<string> | undefined;
  #states: StateRef[] = [];
  #clock = 0;
  #pool: ZygotePool;
  #solver: SmtSolver;
  /** one solver per worker (the first is #solver) */
  #solvers: SmtSolver[] = [];
  /** per worker, the solver for bit-vector queries */
  #bvSolvers = new Map<SmtSolver, SmtSolver>();
  #map: TraceMap;
  #mapDir: string;
  #siteKeys = new Map<string, string>();
  #cache: QueryCache;
  #created = performance.now();
  // relevance: inputs that focus branches depend on stay symbolic, the
  // others run concrete once the focus has been reached
  #relevant = new Set<string>();
  #seenVars = new Set<string>();
  #focusReached = false;
  #relevanceOff = false;
  #concrete: string[] | undefined;
  #concreteStale = true;
  // search
  #coveredSides = 0;
  /** shapes of the runs so far */
  #shapes = new Set<number>();
  /** branch sides executed by some run (see SymTrace.cov) */
  #edges = new Set<number>();
  // mutation
  readonly mutationStats: MutationStats = { run: 0, kept: 0, edges: 0 };
  #rng: Rng | undefined;
  /** mutants made of each seed run */
  #mutantsOf = new Map<number, number>();
  /** per run: the sides its path leaves untaken, and what they are worth at one coverage count (see #untakenGain) */
  #untaken = new Map<number, { sides: { site: string; dir: boolean; key: string }[]; version: number; gain: number }>();
  /** which sites are in dependencies or shims (see #isLibrarySite) */
  #librarySites = new Map<string, boolean>();
  /** the first run that may be a seed: earlier ones predate an assumption */
  #seedsFrom = 0;
  #constantsByFile = new Map<string, Constant[]>();
  /** failed attempts per "site|dir" */
  readonly sideAttempts = new Map<string, number>();
  /** attempts without the loops per "site|dir" */
  #loopTries = new Map<string, number>();
  #loopsByFile = new Map<string, StaticLoop[]>();
  /** sides an optimistic model was tried for */
  #optimisticTried = new Set<string>();
  /** declared refinements compiled per schema node and variable */
  #declaredTerms = new WeakMap<SchemaNode, Map<string, Declared | undefined>>();
  /** recent solver models, candidate answers for later queries (newest last) */
  #models: Map<string, ModelValue>[] = [];
  #rounds: RoundBudget;
  #gainMemo = new Map<string, number>();
  #gainVersion = -1;
  #staticByFile = new Map<string, StaticBranch[]>();
  /** call distance to the focus per function (directed strategy) */
  #callDist: Map<FunctionInfo, number> | undefined;
  #nextAssumption = 0;
  // seeds
  #seeded = false;
  readonly #seedRuns: Record<SeedKind, number> = { test: 0, schema: 0 };
  readonly #seedSkipped: Record<string, number> = {};
  readonly #seedMismatches: SeedReport["mismatches"] = [];
  #expectedBySeeds = new Set<string>();
  /** branch sides test seeds reached, as "site|dir" */
  #testSides = new Set<string>();
  /** seed runs whose unexplored sides are not frontier items yet */
  #pendingSeeds: RunRecord[] = [];
  /** variable values of the first seeds that added coverage */
  #seedModels: Map<string, ModelValue>[] = [];
  #validators: Validators | undefined;
  #schemasSeeded = false;
  /** findings whose input the schemas were already asked about */
  #rejectionsJudged = new Set<string>();
  /** runs of test seeds, with what their calls did */
  #testRuns: { seed: Seed; rec: RunRecord }[] = [];
  /** conditions read from fast-check generators in the tests */
  #testConditions: { generators: TestCondition[]; preconditions: TestCondition[] } = { generators: [], preconditions: [] };

  private constructor(schema: TargetSchema, opts: Opts, pool: ZygotePool, solver: SmtSolver, map: TraceMap, mapDir: string) {
    this.#rounds = new RoundBudget(opts.refineRounds);
    this.schema = schema;
    this.opts = opts;
    this.#pool = pool;
    this.#solver = solver;
    this.#solvers = [solver];
    this.#map = map;
    this.#mapDir = mapDir;
    this.target = `${path.relative(process.cwd(), opts.file)}#${opts.exportName}`;
    this.#cache = openQueryCache(opts.cache ? path.join(opts.cacheDir, "solver.jsonl") : undefined);
  }

  /** current values for the process-wide gauges (see metrics.ts) */
  gauges() {
    const cov = this.coverageSummary();
    return {
      sidesCovered: cov.sidesCovered,
      sidesTotal: cov.sidesTotal,
      frontier: this.frontierSummary(),
      liveStates: this.#states.length,
      solverMsByFate: this.solverMsByFate(),
      concretizedVars: this.concreteInputs()?.length ?? 0,
    };
  }

  static async create(o: SessionOptions): Promise<Session> {
    const opts: Opts = {
      file: path.resolve(o.file),
      exportName: o.exportName,
      tsconfig: o.tsconfig,
      outDir: o.outDir,
      ledgerDir: path.resolve(o.ledgerDir ?? path.join(process.cwd(), ".concolic", "ledger")),
      against: o.against,
      numberSort: o.numberSort ?? "Int",
      numberBound: o.numberBound ?? 2 ** 31,
      maxArrayLength: o.maxArrayLength ?? 6,
      typeRefinements: o.typeRefinements ?? true,
      runTimeoutMs: o.runTimeoutMs ?? 2000,
      solverTimeoutMs: o.solverTimeoutMs ?? 1000,
      quickTimeoutMs: Math.min(o.quickTimeoutMs ?? 150, o.solverTimeoutMs ?? 1000),
      mediumTimeoutMs: mediumBudget(o),
      maxDepth: o.maxDepth ?? 2000,
      workers: o.workers === "auto" ? Math.min(8, Math.max(1, os.availableParallelism() - 1)) : Math.max(1, o.workers ?? 1),
      poolSize: Math.max(o.poolSize ?? 1, o.workers === "auto" ? Math.min(8, Math.max(1, os.availableParallelism() - 1)) : (o.workers ?? 1)),
      // resumed runs would have to patch both versions' arguments
      resume: o.against ? false : (o.resume ?? "auto"),
      checkpointInterval: o.checkpointInterval ?? 8,
      checkpointsPerRun: o.checkpointsPerRun ?? 4,
      maxStates: o.maxStates ?? 64,
      verifyResumes: o.verifyResumes ?? 0,
      replayOnV8: o.replayOnV8 ?? true,
      replayTimeoutMs: o.replayTimeoutMs ?? Math.max(5000, (o.runTimeoutMs ?? 2000) * 2),
      metricsFile: o.metricsFile ?? process.env.CONCOLIC_METRICS_FILE,
      slice: o.slice ?? true,
      concretize: o.concretize ?? true,
      unsatCores: o.unsatCores ?? true,
      optimistic: o.optimistic ?? true,
      loopFree: o.loopFree ?? false,
      bv: o.bv ?? process.env.CONCOLIC_BV !== "0",
      refine: o.refine ?? true,
      refineRounds: o.refineRounds ?? 0,
      refineHints: o.refineHints ?? true,
      refineCandidates: o.refineCandidates ?? 8,
      search: o.search ?? (process.env.CONCOLIC_SEARCH as "off" | "measure" | "on" | undefined) ?? "on",
      searchMs: o.searchMs ?? 20,
      shapeGuidance: o.shapeGuidance ?? true,
      mutate: o.mutate ?? true,
      interleave: o.interleave ?? true,
      asyncFailures: o.asyncFailures ?? false,
      mutateSeed: o.mutateSeed ?? 1,
      cache: o.cache ?? true,
      validators: o.validators ?? true,
      cacheDir: path.resolve(
        o.cacheDir ?? (o.ledgerDir ? path.join(o.ledgerDir, "cache") : path.join(process.cwd(), ".concolic", "cache")),
      ),
    };
    const schema = extractSchema(
      { file: opts.file, exportName: opts.exportName },
      { tsconfig: opts.tsconfig, maxArrayLength: opts.maxArrayLength },
    );
    // the Node shims' symbolic sources (fs reads, process.env)
    schema.mocks = [...BUILTIN_MOCKS, ...(schema.mocks ?? [])];
    if (opts.asyncFailures) {
      // whether an async callback's calls, or a promise parameter, fail is an input too
      const names = [...schema.mocks.filter((m) => m.builtin === "callback" && m.async).map((m) => m.exportName), ...promiseNames(schema)];
      schema.mocks.push(...names.map(failsMock));
    }
    const validators = opts.validators && schema.validators ? await loadValidators(schema.validators, { outDir: opts.outDir }) : undefined;
    const solver = createSolver({ timeoutMs: opts.solverTimeoutMs, unsatCores: opts.unsatCores });
    let s: Session;
    try {
      // before bundling: the harness takes the refined types' example values
      const skipped = await Session.#declaredTypes(
        schema.params.map((p) => ({ name: p.name, node: p.node })),
        opts,
        solver,
      );
      if (!opts.typeRefinements) for (const p of schema.params) p.node = stripRefinements(p.node);
      const shaped = validators ? refineSchema(schema, validatorShapes(schema, validators.loaded)) : schema;
      const { pool, map, mapDir } = await Session.#start(shaped, opts);
      s = new Session(shaped, opts, pool, solver, map, mapDir);
      s.#noteSkipped(skipped);
      s.#noteLeftOut();
    } catch (e) {
      solver.close();
      throw e;
    }
    s.#validators = validators;
    s.#loadLedger();
    trackSession(s);
    return s;
  }

  static async #declaredTypes(
    roots: { name: string; node: SchemaNode }[],
    opts: Opts,
    solver: SmtSolver,
  ): Promise<SkippedRefinement[]> {
    return opts.typeRefinements ? prepareRefinements(roots, opts.numberSort, solver) : [];
  }

  /** declared refinements that are not applied, listed with the unmodeled operations */
  #noteSkipped(skipped: SkippedRefinement[]): void {
    for (const x of skipped) {
      const detail = `${x.at}: ${x.detail}`;
      this.events.set(`unmodeled-refinement|${detail}`, { kind: "unmodeled-refinement", detail, count: 1 });
    }
  }

  /** types no input is generated for, listed with the unmodeled operations */
  #noteLeftOut(): void {
    for (const key of this.events.keys()) if (key.startsWith("unmodeled-type|")) this.events.delete(key);
    const roots = [
      ...this.schema.params.map((p) => ({ name: p.name, node: p.node })),
      ...(this.schema.mocks ?? []).filter((m) => !m.builtin).map((m) => ({ name: `${m.exportName}()`, node: m.returns })),
    ];
    for (const detail of leftOut(roots)) this.events.set(`unmodeled-type|${detail}`, { kind: "unmodeled-type", detail, count: 1 });
  }

  static async #start(schema: TargetSchema, opts: Opts) {
    const { bundlePath, mapPath } = await bundleTarget(
      { file: schema.file, exportName: schema.exportName },
      { schema, outDir: opts.outDir, interleave: opts.interleave, against: opts.against },
    );
    const map = new TraceMap(JSON.parse(await readFile(mapPath, "utf8")));
    const pool = await ZygotePool.start(bundlePath, opts.poolSize);
    return { pool, map, mapDir: path.dirname(mapPath) };
  }

  async close(): Promise<void> {
    untrackSession(this);
    this.#cache.flush();
    for (const x of this.#solvers) x.close();
    for (const x of this.#bvSolvers.values()) x.close();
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
  async mock(module: string, exportName: string, o: { fails?: boolean } = {}): Promise<void> {
    const ms = extractMockSchema(
      { file: path.resolve(module), exportName },
      { tsconfig: this.opts.tsconfig, maxArrayLength: this.opts.maxArrayLength },
    );
    const current = this.schema.mocks ?? [];
    if (current.some((m) => m.exportName === exportName && (m.module !== ms.module || m.builtin))) {
      throw new Error(`a different function named ${exportName} is already mocked`);
    }
    const skipped = await Session.#declaredTypes([{ name: `${exportName}()`, node: ms.returns }], this.opts, this.#solver);
    if (!this.opts.typeRefinements) ms.returns = stripRefinements(ms.returns);
    // with `fails`, whether call k fails is an input too (mock.<name>$fails#k)
    const kept = current.filter((m) => m.exportName !== exportName && m.exportName !== failsName(exportName));
    await this.#rebuild({ ...this.schema, mocks: [...kept, ms, ...(o.fails ? [failsMock(exportName)] : [])] });
    this.#noteSkipped(skipped);
  }

  async unmock(exportName: string): Promise<void> {
    await this.#rebuild({
      ...this.schema,
      mocks: (this.schema.mocks ?? []).filter((m) =>
        m.builtin === "fails" ? m.exportName !== failsName(exportName) : m.builtin || m.exportName !== exportName,
      ),
    });
  }

  async #rebuild(schema: TargetSchema): Promise<void> {
    const { pool, map, mapDir } = await Session.#start(schema, this.opts);
    // states belong to the old bundle's zygotes, which exit with the pool
    for (const st of this.#states) st.node.state = undefined;
    this.#states = [];
    this.resumeStats.liveStates = 0;
    await this.#pool.close();
    this.#pool = pool;
    this.#map = map;
    this.#mapDir = mapDir;
    this.#siteKeys.clear();
    // coverage keys and shapes name places in the old bundle
    this.#edges.clear();
    this.#shapes.clear();
    this.#constantsByFile.clear();
    this.schema = schema;
    this.#noteLeftOut();
    this.#replayBundle = undefined;
    this.#replayBaseBundle = undefined;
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
    const run = await this.runInput(seed);
    // mutants keep the variables assumptions speak about, so only runs that
    // satisfy them may be mutated
    this.#seedsFrom = run.id;
    return { assumption: a, seed: run };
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
    this.#relevant.clear();
    this.#seenVars.clear();
    this.#focusReached = false;
    this.#relevanceOff = false;
    this.#concreteStale = true;
    this.#callDist = undefined;
    for (const r of this.runs) this.#noteRelevance(r);
  }

  /** calls between the function holding `file:line` and the focus (0 inside it) */
  #focusCallDistance(file: string, line: number): number | undefined {
    const f = this.focus;
    if (!f) return undefined;
    this.#callDist ??= callDistances(
      this.sources().filter((x) => !x.includes("/node_modules/") && !x.startsWith(SHIMS_DIR) && existsSync(x)),
      f,
    );
    const fn = functionAt(this.#callDist.keys(), file, line);
    return fn ? this.#callDist.get(fn) : undefined;
  }

  // ---- running -----------------------------------------------------------

  /** Runs one concrete input and adds its path to the tree. */
  async runInput(input: RunInput | unknown[], forItem?: FrontierItem, resume?: ResumePlan): Promise<RunRecord> {
    const inp: RunInput = Array.isArray(input) ? { args: input, mocks: {} } : input;
    return this.#record(inp, await this.#execute(inp, forItem, resume), forItem);
  }

  #execute(inp: RunInput, forItem?: FrontierItem, resume?: ResumePlan): Promise<RunResult> {
    const checkpoints = this.#resumeActive() ? this.#checkpointDepths(forItem) : [];
    const concrete = this.concreteInputs();
    const sent = concrete?.length ? ({ ...inp, concrete } as RunInput) : inp;
    return resume ? this.#resumeRun(sent, resume, checkpoints) : this.#pool.run(sent, { timeoutMs: this.opts.runTimeoutMs, checkpoints });
  }

  /** adds a finished run to the tree, coverage and findings (synchronous) */
  #record(inp: RunInput, r: RunResult, forItem?: FrontierItem, seed?: Seed): RunRecord {
    this.runMs += r.ms;
    const mode = r.resumed !== undefined ? "resumed" : "fresh";
    metrics.runs.inc({ target: this.target, status: r.status, mode });
    metrics.runSeconds.observe({ target: this.target, mode }, r.ms / 1000);
    if (forItem) this.#noteRunTime(r); // the seed run is not typical
    const sym = r.sym;
    // the first shape is no news: where they are all alike, none ever is
    const newShape = sym?.shape !== undefined && this.#shapes.size > 0 && !this.#shapes.has(sym.shape);
    if (sym?.shape !== undefined) this.#shapes.add(sym.shape);
    const parent = forItem && this.runs[forItem.fromRun]!;
    const rec: RunRecord = {
      id: this.runs.length,
      input: inp,
      args: inp.args,
      status: r.status,
      value: r.value,
      error: r.error,
      ...(r.unhandled ? { unhandled: true } : {}),
      decisions: (sym?.trace ?? []).map(([line, col, pc, , taken]) => [this.#siteKey(line, col, pc), taken === 1]),
      forItem: forItem?.id,
      ...(seed ? { seed: { kind: seed.kind, source: seed.source, file: seed.file } } : {}),
      resumedFrom: r.resumed,
      notes: r.notes,
      ms: r.ms,
      t: performance.now() - this.#created,
      solverMs: this.solverStats.ms,
      sym,
      translators: new Map(),
      shapeDistance: newShape ? 0 : Math.min(MAX_SHAPE_DISTANCE, (parent?.shapeDistance ?? MAX_SHAPE_DISTANCE) + 1),
      newEdges: 0,
    };
    for (const k of sym?.cov ?? []) {
      if (this.#edges.has(k)) continue;
      this.#edges.add(k);
      rec.newEdges++;
    }
    this.mutationStats.edges = this.#edges.size;
    this.runs.push(rec);
    const covered = this.#coveredSides;
    const known = this.findingsByKey.size;
    if (sym) {
      for (const [site, taken] of rec.decisions) this.#noteSite(site, taken);
      for (const ev of sym.events) {
        // line 0: raised outside the bundle (e.g. while encoding the result)
        if (ev.line > 0) this.#noteEvent(ev.kind, ev.detail, ev.line, ev.col, ev.count);
      }
    }
    this.#noteRelevance(rec);
    // judge the item first: a diverged side may be retried from this very run
    if (forItem) forItem.status = this.#reached(rec, forItem) ? "seen" : "diverged";
    this.#noteFinding(rec);
    // A seed that adds nothing new only marks its path: its other sides become
    // items when the frontier runs empty, so ranking stays cheap.
    const adds = !seed || this.#coveredSides > covered || this.findingsByKey.size > known;
    this.#addToTree(rec, adds);
    if (!adds) this.#pendingSeeds.push(rec);
    if (seed && adds && sym && this.#seedModels.length < MAX_GUESS_SEEDS) {
      const model = new Map<string, ModelValue>();
      for (const v of sym.vars) {
        const value = runValue(v.kind, v.concrete);
        if (value !== undefined) model.set(v.name, value);
      }
      if (model.size) this.#seedModels.push(model);
    }
    this.#keepStates(rec, r);
    return rec;
  }

  // ---- seeds ---------------------------------------------------------------

  /**
   * Runs inputs from tests or validation schemas. Opaque parts of the
   * parameter types (any, unknown, index signatures) take the shape of the
   * given shapes and of the test calls' values first.
   */
  async addSeeds(seeds: Seed[], o: AddSeedsOptions = {}): Promise<AddSeedsReport> {
    const skipped: Record<string, number> = { ...o.skipped };
    const fromTests = seeds.filter((s) => s.kind === "test");
    const returned = fromTests.filter((s) => s.outcome?.status !== "throw");
    const shapeFrom = returned.length ? returned : fromTests;
    const shapes = this.schema.params.map((_p, i) => {
      const values = shapeFrom.filter((s) => i < s.input.args.length).map((s) => s.input.args[i]);
      return [...(o.shapes?.[i] ?? []), ...(values.length ? [inferNode(values)] : [])];
    });
    const values = this.schema.params.map((_p, i) => seeds.map((s) => s.input.args[i]));
    const refined = refineSchema(this.schema, shapes, values);
    if (refined !== this.schema) await this.#rebuild(refined);

    const accepted = prepareSeeds(this.schema, seeds, skipped);
    const hitBefore = new Set([...this.findingsByKey.values()].filter((f) => f.firstRun >= 0).map((f) => f.key));
    if (accepted.length) this.#seeded = true;
    let run = 0;
    // several at once with several workers, recorded in order
    for (let at = 0; at < accepted.length; at += this.opts.workers) {
      const batch = accepted.slice(at, at + this.opts.workers);
      const results = await Promise.all(batch.map((s) => this.#execute(s.input)));
      batch.forEach((seed, k) => {
        const rec = this.#record(seed.input, results[k]!, undefined, seed);
        run++;
        this.#seedRuns[seed.kind]++;
        metrics.seeds.inc({ target: this.target, kind: seed.kind, result: "run" });
        this.#judgeSeed(seed, rec);
      });
    }
    await this.#judgeRejections();
    for (const [reason, n] of Object.entries(skipped)) countSkip(this.#seedSkipped, reason, n);
    const total = Object.values(skipped).reduce((a, b) => a + b, 0);
    if (total) metrics.seeds.inc({ target: this.target, kind: seeds[0]?.kind ?? "test", result: "skipped" }, total);

    const fresh = [...this.findingsByKey.values()].filter(
      (f) => f.firstRun >= 0 && !hitBefore.has(f.key) && f.triage !== "expected" && f.triage !== "ignored",
    );
    if (this.opts.replayOnV8) for (const f of fresh) if (!f.v8) await this.replayFinding(f.id);
    await this.#saveLedger();
    return {
      run,
      skipped,
      newFindings: fresh.filter((f) => f.v8?.verdict !== "divergent"),
      engineDivergent: fresh.filter((f) => f.v8?.verdict === "divergent"),
      seeds: this.#seedTotals(),
    };
  }

  // ---- validation schemas ----------------------------------------------

  /** the validation schemas in use */
  validatorSummary(): { name: string; param: string; how: "call" | "type" }[] {
    return (this.#validators?.loaded ?? []).map((v) => ({
      name: v.ref.name,
      param: [this.schema.params[v.ref.param]?.name, ...v.ref.path].join("."),
      how: v.ref.how,
    }));
  }

  get validatorErrors(): string[] {
    return this.#validators?.errors ?? [];
  }

  /** a string matching `pattern` with a length in [min, max] */
  async #solvePattern(pattern: string, min: number, max: number): Promise<string | undefined> {
    let term: string;
    try {
      term = regexTestTerm("|p|", pattern, 0);
    } catch {
      return undefined;
    }
    const printable = `(str.in_re |p| (re.* (re.range "${SMALL.chars[0]}" "${SMALL.chars[1]}")))`;
    const length = (hi: number) => [`(>= (str.len |p|) ${min})`, `(<= (str.len |p|) ${hi})`];
    // short and printable first
    for (const extra of [[printable, ...length(Math.min(max, min + SMALL.strLen))], length(max)]) {
      try {
        this.solverCalls++;
        const r = await this.#solver.check(["(declare-const |p| String)"], [term, ...extra], ["|p|"], { timeoutMs: this.opts.solverTimeoutMs });
        const value = r.model.get("|p|");
        if (r.status === "sat" && typeof value === "string") return value;
      } catch (e) {
        this.solverErrors.push(String((e as Error).message));
        return undefined;
      }
    }
    return undefined;
  }

  /** inputs the validation schemas accept, to start behind the validation */
  async #schemaSeeds(): Promise<Seed[]> {
    const loaded = this.#validators?.loaded ?? [];
    if (!loaded.length) return [];
    const values: unknown[][] = [];
    for (const v of loaded) values.push(await validValues(v.jsonSchema, (p, min, max) => this.#solvePattern(p, min, max)));
    const seeds: Seed[] = [];
    const n = Math.max(...values.map((v) => v.length));
    for (let k = 0; k < n; k++) {
      let args = this.defaultInput().args;
      loaded.forEach((v, i) => {
        const value = values[i]![k % values[i]!.length];
        args = args.map((a, p) => (p === v.ref.param ? placeAt(a, v.ref.path, value) : a));
      });
      seeds.push({ input: { args, mocks: {} }, kind: "schema", source: `schema ${loaded.map((v) => v.ref.name).join(", ")}` });
    }
    return seeds;
  }

  /** runs the schemas' seeds, once */
  async #seedFromSchemas(): Promise<void> {
    if (this.#schemasSeeded) return;
    this.#schemasSeeded = true;
    const seeds = await this.#schemaSeeds();
    if (seeds.length) await this.addSeeds(seeds);
  }

  /**
   * A validation error the target's own parse of a parameter threw, for an
   * input the schema rejects on Node too, is how the target is meant to
   * behave: the finding is marked expected.
   */
  async #judgeRejections(): Promise<void> {
    const v = this.#validators;
    if (!v?.loaded.length) return;
    const candidates: { f: Finding; schema: number; value: unknown }[] = [];
    for (const f of this.findingsByKey.values()) {
      if (f.triage !== "new" || f.firstRun < 0 || !VALIDATION_ERRORS.has(f.name ?? "") || this.#rejectionsJudged.has(f.key)) continue;
      this.#rejectionsJudged.add(f.key);
      const schema = v.loaded.findIndex(
        ({ ref }) => ref.at && f.location?.file === ref.at.file && f.location.line >= ref.at.startLine && f.location.line <= ref.at.endLine,
      );
      if (schema < 0) continue;
      const { ref } = v.loaded[schema]!;
      candidates.push({ f, schema, value: valueAt(f.input.args[ref.param], ref.path) });
    }
    const accepted = await v.check(candidates);
    candidates.forEach(({ f, schema }, i) => {
      if (accepted[i] !== false || f.triage !== "new") return;
      const name = v.loaded[schema]!.ref.name;
      f.triage = "expected";
      f.expectedBy = `schema ${name}`;
      f.note = `rejected by schema ${name}`;
      this.#expectedBySeeds.add(f.key);
    });
    if (candidates.length) await this.#saveLedger();
  }

  // ---- tests ----------------------------------------------------------

  /**
   * Seeds the session from the project's passing tests: runs its Vitest and
   * node:test tests that import the target, keeps the arguments of the calls
   * passing tests made, and reads the test files for shapes, fast-check
   * conditions and mocked modules.
   */
  async seedFromTests(o: SeedFromTestsOptions = {}): Promise<TestSeedsReport> {
    const target = { file: this.opts.file, exportName: this.opts.exportName };
    const capture =
      o.capture ??
      (await captureTests({
        root: o.root ?? projectRoot(o.from?.file ?? target.file),
        targets: [{ ...target, from: o.from }],
        runner: o.runner,
        timeoutMs: o.timeoutMs,
        nodeArgs: o.nodeArgs,
      }));
    metrics.captureSeconds.observe({ target: this.target }, capture.ms / 1000);
    const mine = capture.targets.find((t) => t.file === path.resolve(target.file) && t.exportName === target.exportName);
    if (!mine) throw new Error(`the capture does not include ${this.target}`);
    const errors = [...capture.errors];
    let facts: TestFacts | undefined;
    // type checking the tests takes a moment: only when they can say something
    const open = this.schema.params.some((p) => hasOpenParts(p.node));
    if (capture.testFiles.length && (open || capture.testFiles.some((f) => hasTestFacts(readFileSync(f, "utf8"))))) {
      try {
        facts = readTestCalls(o.from ?? target, capture.testFiles, { tsconfig: this.opts.tsconfig, maxArrayLength: this.opts.maxArrayLength });
      } catch (e) {
        errors.push(`reading the test files: ${(e as Error).message}`);
      }
    }
    // generator conditions name the parameters of the function they call
    if (facts && !o.from) this.#testConditions = { generators: facts.generators, preconditions: facts.preconditions };
    const added = await this.addSeeds(seedsOf(mine, facts?.mocks), {
      shapes: facts?.shapes.map((s) => [s]),
      skipped: mine.skipped,
    });
    return {
      ...added,
      capture: {
        runners: capture.runners,
        tests: capture.tests,
        testFiles: capture.testFiles,
        calls: mine.calls.length,
        errors,
        ms: capture.ms,
      },
    };
  }

  /**
   * Conditions tests and schemas suggest for the inputs. None applies until
   * passed to assume().
   */
  async suggestions(): Promise<Suggestion[]> {
    const found = new Map<string, Omit<Suggestion, "usable">>();
    const add = (s: Omit<Suggestion, "usable">) => {
      const prev = found.get(s.expr);
      if (!prev) found.set(s.expr, { ...s, evidence: [...s.evidence] });
      else for (const e of s.evidence) if (!prev.evidence.includes(e)) prev.evidence.push(e);
    };
    const accepted = this.#testRuns.filter(({ seed, rec }) => seed.outcome?.status === "return" && rec.status === "return");

    // the last branch before an asserted throw, negated
    for (const { seed, rec } of this.#testRuns) {
      const last = rec.decisions.length - 1;
      if (!seed.direct || seed.outcome?.status !== "throw" || rec.status !== "throw" || last < 0 || !rec.sym) continue;
      const [site, taken] = rec.decisions[last]!;
      // not a precondition if a passing call goes the same way
      if (this.#isLibrarySite(site) || accepted.some((a) => a.rec.decisions.some(([s, t]) => s === site && t === taken))) continue;
      const expr = prettyBranch(rec.sym, rec.sym.trace[last]![3], !taken, this.schema, envKeysOf(rec));
      add({ expr, kind: "precondition", evidence: [seed.source] });
    }
    for (const [list, conditions] of [
      ["generator", this.#testConditions.generators],
      ["precondition", this.#testConditions.preconditions],
    ] as const) {
      for (const c of conditions) add({ expr: c.expr, kind: list, evidence: [c.at] });
    }
    for (const s of schemaSuggestions(this.schema, this.#validators?.loaded ?? [])) add(s);
    for (const s of rangeSuggestions(this.schema, accepted.map(({ seed }) => ({ args: seed.input.args, source: seed.source })))) add(s);

    const out: Suggestion[] = [];
    for (const s of found.values()) {
      let compiled: CompiledAssumption | undefined;
      try {
        compiled = compileAssumption(s.expr, this.schema);
      } catch {
        // shown, but assume() would not take it
      }
      // a precondition that a passing call breaks is none
      if (compiled && s.kind === "precondition" && (await this.#broken(compiled, accepted.map((a) => a.seed.input)))) continue;
      out.push({ ...s, usable: !!compiled });
    }
    return out;
  }

  /** whether some input makes `condition` false */
  async #broken(condition: CompiledAssumption, inputs: RunInput[]): Promise<boolean> {
    for (const input of inputs.slice(0, 20)) {
      const pins: string[] = [];
      for (const v of condition.vars) {
        const value = valueOfVar(input, this.schema, v.name);
        if (value === undefined) break;
        const kind = Session.#assumptionVar(v).kind;
        const literal = pinLiteral(kind, value, "Int");
        if (literal) pins.push(`(= ${smtVarName(v.name)} ${literal})`);
      }
      if (pins.length !== condition.vars.length) continue;
      const decls = condition.vars.map((v) => this.#declare(Session.#assumptionVar(v), "Int"));
      try {
        this.solverCalls++;
        const r = await this.#solver.check(decls, [...pins, condition.smt("Int")], [], { timeoutMs: this.opts.solverTimeoutMs });
        if (r.status === "unsat") return true;
      } catch (e) {
        this.solverErrors.push(String((e as Error).message));
      }
    }
    return false;
  }

  /** compares a seed's run with what its call did, and marks asserted throws */
  #judgeSeed(seed: Seed, rec: RunRecord): void {
    if (seed.kind === "test") {
      this.#testRuns.push({ seed, rec });
      for (const [site, taken] of rec.decisions) this.#testSides.add(`${site}|${taken}`);
    }
    const expected = seed.outcome;
    if (!expected) return;
    const got: CallOutcome =
      rec.status === "return" ? { status: "return" } : { status: "throw", name: rec.error?.name ?? rec.status, message: rec.error?.message };
    const same = expected.status === got.status && (expected.status === "return" || (got.status === "throw" && expected.name === got.name));
    if (!same) {
      metrics.seeds.inc({ target: this.target, kind: seed.kind, result: "mismatch" });
      if (this.#seedMismatches.length < MAX_MISMATCHES) {
        this.#seedMismatches.push({ source: seed.source, file: seed.file, input: seed.input, expected, got, mocks: seed.mocks });
      }
      return;
    }
    if (expected.status === "throw" && seed.direct && rec.status === "throw") this.#expect(rec, seed.source, `asserted by ${seed.source}`);
  }

  /** marks the run's finding expected, unless someone decided about it */
  #expect(rec: RunRecord, by: string, note: string): void {
    const f = this.findingsByKey.get(this.#findingKey(rec).key);
    if (!f || f.triage !== "new") return;
    f.triage = "expected";
    f.expectedBy = by;
    f.note = note;
    this.#expectedBySeeds.add(f.key);
  }

  /** what seeds contributed, if the session was given any */
  seedReport(): SeedReport | undefined {
    return this.#seeded || Object.keys(this.#seedSkipped).length ? this.#seedTotals() : undefined;
  }

  #seedTotals(): SeedReport {
    let beyond = 0;
    for (const s of this.sites.values()) {
      for (const d of [false, true]) if (s.covered[d ? 1 : 0] && !this.#testSides.has(`${s.site}|${d}`)) beyond++;
    }
    return {
      runs: { ...this.#seedRuns },
      skipped: { ...this.#seedSkipped },
      sidesByTests: this.#testSides.size,
      sidesBeyondTests: beyond,
      expected: this.#expectedBySeeds.size,
      mismatches: [...this.#seedMismatches],
    };
  }

  /** turns the pending seeds' unexplored sides into items; true if it added any */
  #expandSeeds(): boolean {
    const pending = this.#pendingSeeds;
    this.#pendingSeeds = [];
    const before = this.items.length;
    for (const rec of pending) this.#addToTree(rec, true);
    return this.items.length > before;
  }

  /** a side no run has covered that a pending seed's path passes */
  #pendingUncovered(): boolean {
    return this.#pendingSeeds.some((r) => r.decisions.some(([site, taken]) => !this.sites.get(site)?.covered[taken ? 0 : 1]));
  }

  // ---- suspended states ------------------------------------------------------

  #resumeActive(): boolean {
    // a state keeps the concrete inputs of its own run, which a new input
    // need not share once inputs are concretized
    // with several workers, runs go to several zygotes at once
    return this.opts.resume !== false && this.resumeStats.active && this.opts.workers === 1 && !this.concreteInputs()?.length;
  }

  // ---- relevance -------------------------------------------------------------

  /**
   * Inputs (variable names) runs currently treat as concrete: with a focus,
   * once it has been reached, every input no focus branch depends on.
   */
  concreteInputs(): string[] | undefined {
    if (!this.opts.concretize || !this.focus || !this.#focusReached || this.#relevanceOff) return undefined;
    if (this.#concreteStale) {
      // what is scheduled or fails acts through the harness's branches, which no relevance reaches
      this.#concrete = [...this.#seenVars].filter((n) => !this.#relevant.has(n) && !isScheduleVar(n)).sort();
      this.#concreteStale = false;
    }
    return this.#concrete;
  }

  #noteRelevance(rec: RunRecord): void {
    const sym = rec.sym;
    if (!this.focus || !sym) return;
    const f = this.focus;
    for (const v of sym.vars) {
      if (!this.#seenVars.has(v.name)) {
        this.#seenVars.add(v.name);
        this.#concreteStale = true;
      }
    }
    let tr: SmtTranslator | undefined;
    sym.trace.forEach(([, , , node], i) => {
      const src = this.sites.get(rec.decisions[i]![0])?.source;
      if (!src) return;
      const inFocus = src.file === f.file && src.line >= f.startLine && src.line <= f.endLine;
      if (inFocus) this.#focusReached = true;
      // Branches in the function(s) holding the focus count too: a focus
      // condition not reached yet may test an input that so far only
      // appeared there (concretized, it could never be solved for).
      else if (this.#focusCallDistance(src.file, src.line) !== 0) return;
      tr ??= this.#translator(rec, this.opts.numberSort);
      for (const v of tr.varsOf(node)) {
        if (!this.#relevant.has(v)) {
          this.#relevant.add(v);
          this.#concreteStale = true;
        }
      }
    });
  }

  /**
   * Gives up concretizing (the focus stays uncovered without the other
   * inputs) and re-runs the runs that reached the focus fully symbolic, so
   * their branches on those inputs join the frontier. False if it was off.
   */
  async #relax(): Promise<boolean> {
    if (!this.concreteInputs()?.length) return false;
    this.#relevanceOff = true;
    const f = this.focus!;
    const seen = new Set<string>();
    for (const r of [...this.runs]) {
      const inFocus = r.decisions.some(([site]) => {
        const src = this.sites.get(site)?.source;
        return !!src && src.file === f.file && src.line >= f.startLine && src.line <= f.endLine;
      });
      const key = JSON.stringify(r.input);
      if (!inFocus || seen.has(key)) continue;
      seen.add(key);
      await this.runInput(r.input);
      if (seen.size >= 32) break;
    }
    return true;
  }

  /** auto mode: compares mean run times and stops resuming when it does not pay */
  #noteRunTime(r: RunResult): void {
    const st = this.resumeStats;
    if (r.resumed !== undefined) st.resumedMs += (r.ms - st.resumedMs) / Math.max(1, st.resumed);
    else {
      this.#freshRuns++;
      st.freshMs += (r.ms - st.freshMs) / this.#freshRuns;
    }
    if (this.opts.resume === "auto" && st.active && st.resumed >= 8 && st.resumedMs > st.freshMs * 0.8) {
      st.active = false;
      for (const s of this.#states) s.zygote.drop(s.id);
      for (const s of [...this.#states]) this.#forgetState(s);
    }
  }

  /** where a run should leave states: from the item's branch on, spaced out */
  #checkpointDepths(forItem?: FrontierItem): number[] {
    const start = forItem ? forItem.depth : 0;
    const out: number[] = [];
    for (let k = 0; k < this.opts.checkpointsPerRun; k++) out.push(start + k * this.opts.checkpointInterval);
    if (forItem?.node.state) out.shift();
    return out;
  }

  async #resumeRun(inp: RunInput, plan: ResumePlan, checkpoints: number[]): Promise<RunResult> {
    const st = plan.state;
    st.lastUsed = ++this.#clock;
    const timeoutMs = this.opts.runTimeoutMs;
    const r = await st.zygote.resume(st.id, plan.vars, inp, { timeoutMs, checkpoints });
    if (r.status === "error" && r.error?.name === "ResumeError") {
      this.resumeStats.errors++;
      metrics.resumes.inc({ target: this.target, result: "error" });
      this.resumeErrors.push(r.error.message);
      this.#forgetState(st);
      return this.#pool.run(inp, { timeoutMs, checkpoints });
    }
    this.resumeStats.resumed++;
    metrics.resumes.inc({ target: this.target, result: "resumed" });
    if (this.opts.verifyResumes > 0 && Math.random() < this.opts.verifyResumes) {
      const fresh = await this.#pool.run(inp, { timeoutMs });
      this.resumeStats.verified++;
      const a = runSignature(r);
      const b = runSignature(fresh);
      if (a !== b) {
        this.resumeStats.mismatches++;
        metrics.resumes.inc({ target: this.target, result: "mismatch" });
        this.resumeMismatches.push({ input: inp, state: st.id, resumed: a, rerun: b });
        for (const c of r.checkpoints) r.zygote?.drop(c.state); // states from a bad resume
        return { ...fresh, checkpoints: [] };
      }
    }
    return r;
  }

  /** attaches the states a run left to its tree nodes */
  #keepStates(rec: RunRecord, r: RunResult): void {
    if (!this.#resumeActive()) {
      for (const c of r.checkpoints) r.zygote?.drop(c.state);
      return;
    }
    for (const c of r.checkpoints) {
      this.resumeStats.checkpoints++;
      let node: TreeNode | undefined = this.#root;
      for (let i = 0; i < c.depth && node; i++) {
        const d = rec.decisions[i];
        node = d ? this.#at(node, d[0]).children[d[1] ? 1 : 0] : undefined;
      }
      const next = rec.decisions[c.depth];
      if (node && next) node = this.#at(node, next[0]);
      // a state at a branch of the harness is partway through building an
      // input: resumed, it would finish with the old values
      const harness = next && this.#isHarnessSite(next[0]);
      if (!node || node.state || !r.zygote || harness) {
        r.zygote?.drop(c.state);
        continue;
      }
      const ref: StateRef = { id: c.state, zygote: r.zygote, run: rec.id, depth: c.depth, node, lastUsed: ++this.#clock };
      node.state = ref;
      this.#states.push(ref);
    }
    while (this.#states.length > this.opts.maxStates) {
      let lru = this.#states[0]!;
      for (const s of this.#states) if (s.lastUsed < lru.lastUsed) lru = s;
      this.#forgetState(lru);
      lru.zygote.drop(lru.id);
    }
    this.resumeStats.liveStates = this.#states.length;
  }

  #forgetState(st: StateRef): void {
    st.node.state = undefined;
    this.#states = this.#states.filter((s) => s !== st);
    this.resumeStats.liveStates = this.#states.length;
  }

  /** nearest suspended state on the path to `node` (inclusive) */
  #nearestState(node: TreeNode): StateRef | undefined {
    for (let n: TreeNode | undefined = node; n; n = n.parent) if (n.state) return n.state;
    return undefined;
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
    const d = taken ? 1 : 0;
    if (!s.covered[d]) {
      s.covered[d] = true;
      this.#coveredSides++;
    }
  }

  #noteEvent(kind: string, detail: string, line: number, col: number, count: number): void {
    const source = this.toSource(line, col);
    const key = `${kind}|${detail}|${source ? `${source.file}:${source.line}:${source.column}` : `${line}:${col}`}`;
    metrics.unmodeled.inc({ target: this.target, kind }, count);
    const e = this.events.get(key);
    if (e) e.count += count;
    else this.events.set(key, { kind, detail, source, count });
  }

  /** a condition left out of queries, listed once per place and reason */
  #noteUntranslatable(tr: SmtTranslator, [line, col]: SymBranch): void {
    const why = tr.lastUnsupported ?? "no SMT form";
    const key = `${line}:${col}|${why}`;
    if (this.#untranslatable.has(key)) return;
    this.#untranslatable.add(key);
    this.#noteEvent("untranslatable", why, line, col, 1);
  }

  /** solver time per source position of the branches asked for, most first */
  siteCosts(): { source: SourceLoc; ms: number; calls: number }[] {
    const by = new Map<string, { source: SourceLoc; ms: number; calls: number }>();
    for (const it of this.items) {
      const c = this.itemCosts.get(it.id);
      const source = c && Session.#siteSource(it.site);
      if (!source) continue;
      const key = `${source.file}:${source.line}:${source.column}`;
      const e = by.get(key) ?? { source, ms: 0, calls: 0 };
      e.ms += c.ms;
      e.calls += c.calls;
      by.set(key, e);
    }
    return [...by.values()].sort((a, b) => b.ms - a.ms);
  }

  /** the node for `site` at `node`'s prefix (created as a sibling if needed) */
  #at(node: TreeNode, site: string): TreeNode {
    if (node.site === undefined || node.site === site) {
      node.site ??= site;
      return node;
    }
    node.alts ??= new Map();
    let a = node.alts.get(site);
    if (!a) {
      this.nondeterministic++;
      a = { site, children: [undefined, undefined], status: [undefined, undefined], parent: node.parent, depth: node.depth };
      node.alts.set(site, a);
    }
    return a;
  }

  #addToTree(rec: RunRecord, createItems = true): void {
    let node = this.#root;
    rec.decisions.forEach(([site, taken], depth) => {
      node = this.#at(node, site);
      const d = taken ? 1 : 0;
      const o = 1 - d;
      node.status[d] = "seen";
      // with seeds, a path another run took needs no solving
      const own = this.#seeded ? node.items?.[d] : undefined;
      if (own && (own.status === "open" || own.status === "deferred")) own.status = "seen";
      // A side whose item diverged is retried from a later run: that run may
      // carry a better constraint for the branch (e.g. a real comparison
      // where the first run only saw an absent value).
      const prev = node.items?.[o];
      node.retries ??= [0, 0];
      const retry = prev?.status === "diverged" && prev.fromRun !== rec.id && node.retries[o] < MAX_SIDE_RETRIES;
      if (createItems && (node.status[o] === undefined || retry) && depth < this.opts.maxDepth) {
        if (retry) node.retries[o]++;
        node.status[o] = "open";
        const item = new Item(this.items.length, this.#frontier.side(site, !taken), depth, rec.id, node);
        this.items.push(item);
        node.items ??= [undefined, undefined];
        node.items[o] = item;
      }
      node.children[d] ??= { children: [undefined, undefined], status: [undefined, undefined], parent: node, depth: depth + 1 };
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

  /** what tells findings apart, and where the failure was */
  #findingKey(run: Pick<RunRecord, "status" | "error" | "unhandled">): { key: string; loc?: SourceLoc } {
    const loc = this.#errorLocation(run.error?.stack, VALIDATION_ERRORS.has(run.error?.name ?? ""));
    const msg = run.error?.message?.replace(/-?\d+(\.\d+)?/g, "N");
    const where = loc ? `${path.relative(process.cwd(), loc.file)}:${loc.line}:${loc.column}` : "";
    // same error type thrown at the same place is one finding, whatever the
    // message says (messages often embed input values); without a location
    // the normalized message tells findings apart
    const base = where ? `${run.status}|${run.error?.name ?? ""}|${where}` : `${run.status}|${run.error?.name ?? ""}|${msg ?? ""}`;
    // a rejection nobody handled is told apart from the same error thrown
    return { key: run.unhandled ? `${base}|unhandled` : base, loc };
  }

  #noteFinding(rec: RunRecord): void {
    if (rec.status === "return") return;
    const { key, loc } = this.#findingKey(rec);
    const f = this.findingsByKey.get(key);
    if (f) {
      f.count++;
      this.#expectMockFailure(f, rec);
      if (f.firstRun < 0) {
        // known from the ledger, hit again now
        f.firstRun = rec.id;
        f.input = rec.input;
        f.args = rec.args;
        f.envKeys = envKeysOf(rec);
      }
      return;
    }
    metrics.findings.inc({ target: this.target, kind: rec.status });
    const created: Finding = {
      id: this.findingsByKey.size,
      key,
      kind: rec.status as Finding["kind"],
      name: rec.error?.name,
      message: rec.error?.message,
      location: loc,
      ...(rec.unhandled ? { unhandled: true } : {}),
      input: rec.input,
      args: rec.args,
      firstRun: rec.id,
      count: 1,
      triage: "new",
      envKeys: envKeysOf(rec),
    };
    this.#expectMockFailure(created, rec);
    this.findingsByKey.set(key, created);
    void this.#saveLedger();
  }

  /**
   * A mocked call that was made to fail and whose error reaches the caller as
   * it is: the target let a dependency's failure through, which is what a
   * function without a handler does. Not a finding to review; a failure that
   * is wrapped, changed or left unhandled still is.
   */
  #expectMockFailure(f: Finding, rec: Pick<RunRecord, "error" | "unhandled">): void {
    if (f.triage !== "new" || rec.unhandled || rec.error?.name !== "MockFailure") return;
    f.triage = "expected";
    f.expectedBy = "mock failure";
    f.note = "a mocked call was made to fail (mock.<name>$fails) and the target does not handle it";
  }

  /** the first frame in a source; `skipLibraries`: outside node_modules */
  #errorLocation(stack?: string, skipLibraries = false): SourceLoc | undefined {
    if (!stack) return undefined;
    for (const m of stack.matchAll(/:(\d+):(\d+)\)?\s*$/gm)) {
      const loc = this.toSource(Number(m[1]), Number(m[2]));
      if (loc && !loc.file.endsWith("<harness>") && !(skipLibraries && loc.file.includes("/node_modules/"))) return loc;
    }
    return undefined;
  }

  /** absolute paths of the source files bundled for the target */
  sources(): string[] {
    return (this.#map.sources ?? [])
      .filter((x): x is string => !!x)
      .map((x) => path.resolve(this.#mapDir, x))
      .filter((f) => !f.endsWith("<harness>"));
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
   * assumptions and `extra` asserted; small values tried first. With
   * `resumeExtra`, a second, incremental layer adds those constraints (a
   * state's pins and structure). Returns models by variable name.
   *
   * "unsat" holds for strings of every length: where only the tiers' size
   * bounds make a query unsat, an open-tail check has to prove it, or the
   * string theory gets the query without them, and "scope" comes back when
   * neither settles it. `pinned`: some of `extra` are guesses, so none of this
   * is worth doing.
   */
  async #query(
    traceVars: VarLike[],
    traceDecls: string[],
    sort: NumberSort,
    extra: string[],
    resumeExtra?: string[],
    assumptions: Assumption[] = this.assumptions,
    solver: SmtSolver = this.#solver,
    mode: SolveMode = "full",
    narrowed: Hint[] = [],
    near?: ReadonlyMap<string, ModelValue>,
    pinned = false,
  ): Promise<QueryResult> {
    const quick = mode === "quick";
    const budget = quick ? this.opts.quickTimeoutMs : mode === "medium" ? this.opts.mediumTimeoutMs : this.opts.solverTimeoutMs;
    const declared = new Set(traceVars.map((v) => v.name));
    const vars = [...traceVars];
    const decls = [...traceDecls];
    for (const a of assumptions) {
      for (const av of a.compiled.vars) {
        if (declared.has(av.name)) continue;
        declared.add(av.name);
        const v = Session.#assumptionVar(av);
        vars.push(v);
        decls.push(this.#declare(v, sort));
      }
    }
    const domains = [...vars.flatMap((v) => this.#domain(v, sort)), ...distinctKeys(vars)];
    const assumed = assumptions.map((a) => a.compiled.smt(sort));
    const names = vars.map((v) => smtVarName(v.name));
    // Only variables the constraints mention take model values; the rest
    // keep their current values. (Z3 picks arbitrary values for the others,
    // e.g. an unmentioned "present" flag of a value the path relies on.)
    // through define-funs (named subterms) to the variables they use
    const funs = new Map<string, string>();
    for (const d of decls) {
      const m = /^\(define-fun (\|[^|]*\|)/.exec(d);
      if (m) funs.set(m[1]!, d);
    }
    const mentions = (cs: string[]) => {
      const out = new Set<string>();
      const scan = (text: string) => {
        for (const m of text.matchAll(/\|[^|]*\|/g)) {
          if (out.has(m[0])) continue;
          out.add(m[0]);
          const body = funs.get(m[0]);
          if (body) scan(body);
        }
      };
      for (const c of cs) scan(c);
      return out;
    };
    const freshMentioned = mentions([...extra, ...assumed]);
    const resumeMentioned = mentions([...extra, ...assumed, ...(resumeExtra ?? [])]);
    const byName = (model: Map<string, ModelValue>, mentioned: Set<string>) => {
      const out = new Map<string, ModelValue>();
      for (const v of vars) {
        const key = smtVarName(v.name);
        if (!mentioned.has(key)) continue;
        const val = model.get(key);
        if (val !== undefined) out.set(v.name, val);
      }
      return out;
    };
    // cores are per number sort: the same text means different things in Int
    // and Real
    const scoped = (cs: string[]) => cs.map((c) => `${sort}\u0000${c}`);
    /** is there any size bound on strings to see past */
    const strings = !pinned && vars.some((v) => v.kind === SymKind.STR);
    // the query whatever the strings' lengths: the large tier's other bounds
    const anyLength = [
      ...domains,
      ...vars.flatMap((v) => (v.kind === SymKind.STR ? [] : this.#bounds(v, sort, "large", near?.get(v.name)))),
      ...assumed,
      ...extra,
    ];
    const proven = async () => this.opts.bv && strings && (await this.#prove(decls, anyLength, solver, budget, scoped));
    const tiers: Tier[] = [...(this.opts.bv ? (["tiny"] as const) : []), "small", ...(quick ? [] : (["large"] as const))];
    for (const tier of tiers) {
      // the path puts a variable outside this tier: nothing to find in it
      if (tier !== "large" && narrowed.some((h) => this.#outside(h, tier, near?.get(h.name)))) {
        if (quick && tier !== "tiny") return { fresh: "scope" };
        continue;
      }
      const bounds = vars.flatMap((v) => this.#bounds(v, sort, tier, near?.get(v.name), narrowed));
      const layer = [...domains, ...bounds, ...assumed, ...extra];
      const layers = [layer];
      // an empty resume layer would re-check the same constraints
      const resuming = !!resumeExtra?.length;
      if (resuming) layers.push(resumeExtra!);

      // known answers: an unsat core inside this query, or the same query
      const boundSet = new Set(bounds);
      const core = this.#cache.unsatCore(scoped(layer));
      if (core) {
        this.solverStats.cacheHits.core++;
        metrics.cacheHits.inc({ target: this.target, kind: "core" });
        // a core without size bounds holds for every tier
        if (!core.some((c) => boundSet.has(c.slice(sort.length + 1)))) return { fresh: "unsat" };
        if (quick && tier !== "tiny") return { fresh: "scope" };
        continue;
      }
      const key = queryKey(decls, layer);
      const known = this.#cache.get(key);
      if (known && (known.s === "unsat" || (known.s === "unknown" && known.b >= budget) || (known.s === "sat" && !resuming))) {
        this.solverStats.cacheHits.exact++;
        metrics.cacheHits.inc({ target: this.target, kind: "exact" });
        if (known.s === "unsat") {
          if (quick && tier !== "tiny") return { fresh: "scope" };
          continue;
        }
        if (known.s === "unknown") return { fresh: "unknown" };
        const m = new Map(Object.entries(known.m));
        return resumeExtra ? { fresh: byName(m, freshMentioned), resume: byName(m, resumeMentioned) } : { fresh: byName(m, freshMentioned) };
      }

      this.solverCalls++;
      let res: SolveResult[] | undefined;
      const tq = performance.now();
      // each tier's bounds make it a finite problem: bit-vectors first, the
      // string theory for what the encoding does not cover
      if (this.opts.bv) {
        try {
          // The ranges the path implies narrow the encoding. They add nothing
          // to the query, so models, cache keys and cores stay those of the
          // query itself: a core lists what a range follows from instead.
          const inLayers = new Set(layers.flat());
          const from = new Map(narrowed.filter((h) => !inLayers.has(h.text)).map((h) => [h.text, [...h.from, ...assumed]]));
          const hinted = [[...layers[0]!, ...from.keys()], ...layers.slice(1)];
          res = await checkBv(this.#bvFor(solver), decls, hinted, names, { timeoutMs: budget });
          // not every solver reports cores (STP): all it was given is one
          if (res[0]!.status === "unsat" && this.opts.unsatCores) res[0]!.core ??= hinted[0]!;
          for (const x of res) {
            x.solver = `${x.solver as SolverKind}-bv`;
            if (x.core) x.core = [...new Set(x.core.flatMap((c) => from.get(c) ?? [c]))];
          }
        } catch (e) {
          if (!(e instanceof BvUnsupported)) this.solverErrors.push(`bv: ${String((e as Error).message)}`);
          res = undefined;
        }
        // the tiny tier exists only as bit-vectors
        if (!res && tier === "tiny") continue;
        // gave up at tiny scope: the small tier decides
        if (res && tier === "tiny" && res[res.length - 1]!.status === "unknown") {
          this.#noteQuery("unknown", res[res.length - 1]!.solver, tier, performance.now() - tq);
          continue;
        }
        // A bit-vector unknown stays unknown: on the logged corpus, the string
        // theory never settled a query the encoding gave up on.
      }
      try {
        res ??= await solver.checkLayers(decls, layers, names, { timeoutMs: budget });
      } catch (e) {
        this.solverErrors.push(String((e as Error).message));
        this.#noteQuery("error", undefined, tier, performance.now() - tq);
        return { fresh: "error" };
      }
      const [f, r] = res;
      this.#noteQuery(f!.status, f!.solver, tier, performance.now() - tq);
      // not every solver reports cores (STP): all of the layer is one
      if (f!.status === "unsat" && this.opts.unsatCores) f!.core ??= layer;
      if (f!.status === "sat") this.#cache.set(key, { s: "sat", m: Object.fromEntries(f!.model) });
      else if (f!.status === "unknown") this.#cache.set(key, { s: "unknown", b: budget });
      else if (f!.core?.length) {
        this.#cache.addCore(scoped(f!.core));
        if (!f!.core.some((c) => boundSet.has(c))) return { fresh: "unsat" };
        // A bit-vector core always holds its variables' size bounds (the
        // encoding needs them). Without them it is small: the string theory
        // often proves it unsat for every size at once, sparing the
        // remaining tiers.
        if (f!.solver?.endsWith("-bv") && !pinned) {
          if (await proven()) return { fresh: "unsat" };
          const core = f!.core.filter((c) => !boundSet.has(c));
          // the core's own declarations: the same core of another query is
          // the same lift
          const used = mentions(core);
          const own = decls.filter((d) => {
            const name = /^\((?:declare-const|define-fun) (\|[^|]*\|)/.exec(d)?.[1];
            return !name || used.has(name);
          });
          if (await this.#lift(decls, core, queryKey(own, core), solver, budget, scoped)) return { fresh: "unsat" };
        }
      } else this.#cache.set(key, { s: "unsat" });
      if (resumeExtra && !resumeExtra.length && f!.status === "sat") {
        return { fresh: byName(f!.model, freshMentioned), resume: byName(f!.model, resumeMentioned) };
      }
      if (r?.status === "sat") return { fresh: byName(f!.model, freshMentioned), resume: byName(r.model, resumeMentioned) };
      if (f!.status === "sat") return { fresh: byName(f!.model, freshMentioned) };
      if (f!.status === "unknown") return { fresh: "unknown" };
      if (quick && tier !== "tiny") return { fresh: "scope" };
    }
    // unsat within every tier's size bounds
    if (!strings || (await proven())) return { fresh: "unsat" };
    if (mode !== "full") return { fresh: "scope" };

    // the last look: no bound on any string
    const layers = resumeExtra?.length ? [anyLength, resumeExtra] : [anyLength];
    const answer = (fresh: Map<string, ModelValue>, resume?: Map<string, ModelValue>): QueryResult => ({
      fresh: byName(fresh, freshMentioned),
      ...(resume ? { resume: byName(resume, resumeMentioned) } : {}),
    });
    if (this.#cache.unsatCore(scoped(anyLength))) {
      this.solverStats.cacheHits.core++;
      metrics.cacheHits.inc({ target: this.target, kind: "core" });
      return { fresh: "unsat" };
    }
    const key = queryKey(decls, anyLength);
    const known = this.#cache.get(key);
    if (known && (known.s === "unsat" || (known.s === "unknown" && known.b >= budget) || (known.s === "sat" && layers.length === 1))) {
      this.solverStats.cacheHits.exact++;
      metrics.cacheHits.inc({ target: this.target, kind: "exact" });
      if (known.s !== "sat") return { fresh: known.s === "unsat" ? "unsat" : "scope" };
      const m = new Map(Object.entries(known.m));
      return answer(m, resumeExtra ? m : undefined);
    }
    this.solverCalls++;
    const t = performance.now();
    let res: SolveResult[];
    try {
      res = await solver.checkLayers(decls, layers, names, { timeoutMs: budget });
    } catch (e) {
      this.solverErrors.push(String((e as Error).message));
      this.#noteQuery("error", undefined, "unbounded", performance.now() - t);
      return { fresh: "scope" };
    }
    const [f, r] = res;
    this.#noteQuery(f!.status, f!.solver, "unbounded", performance.now() - t);
    if (f!.status === "unsat") {
      if (f!.core?.length) this.#cache.addCore(scoped(f!.core));
      else this.#cache.set(key, { s: "unsat" });
      return { fresh: "unsat" };
    }
    if (f!.status === "unknown") {
      this.#cache.set(key, { s: "unknown", b: budget });
      return { fresh: "scope" };
    }
    this.#cache.set(key, { s: "sat", m: Object.fromEntries(f!.model) });
    if (resumeExtra && !resumeExtra.length) return answer(f!.model, f!.model);
    return answer(f!.model, r?.status === "sat" ? r.model : undefined);
  }

  /**
   * Is the query unsat for strings of every length? An open-tail bit-vector
   * check (see proveBv) of its constraints without the strings' size bounds;
   * the core of a proof joins the others.
   */
  async #prove(
    decls: string[],
    layer: string[],
    solver: SmtSolver,
    budget: number,
    scoped: (cs: string[]) => string[],
  ): Promise<boolean> {
    const key = `prove:${queryKey(decls, layer)}`;
    const ms = Math.min(budget, PROVE_MS);
    const known = this.#cache.get(key);
    // ("sat" here: no proof to be had)
    if (known && (known.s !== "unknown" || known.b >= ms)) return known.s === "unsat";
    const t = performance.now();
    let r: SolveResult;
    try {
      r = await proveBv(this.#bvFor(solver), decls, layer, { timeoutMs: ms });
    } catch (e) {
      if (!(e instanceof BvUnsupported)) this.solverErrors.push(`prove: ${String((e as Error).message)}`);
      this.#cache.set(key, { s: "sat", m: {} });
      return false;
    }
    this.solverCalls++;
    this.solverStats.proofs.n++;
    this.solverStats.proofs.ms += performance.now() - t;
    this.#noteQuery(r.status, r.solver && `${r.solver}-bv`, "prove", performance.now() - t);
    if (r.status !== "unsat") {
      this.#cache.set(key, { s: "unknown", b: ms });
      return false;
    }
    this.solverStats.proofs.proven++;
    this.#cache.set(key, { s: "unsat" });
    if (r.core?.length) this.#cache.addCore(scoped(r.core));
    return true;
  }

  /** is `core` unsat without size bounds (string theory, short budgets)? */
  async #lift(
    decls: string[],
    core: string[],
    coreKey: string,
    solver: SmtSolver,
    budget: number,
    scoped: (cs: string[]) => string[],
  ): Promise<boolean> {
    if (!core.length) return false;
    const budgets = { z3: Math.min(budget, LIFT_MS.z3), cvc5: Math.min(budget, LIFT_MS.cvc5) };
    // most lifts fail, and a core fails again: remember which
    const key = `lift:${coreKey}`;
    const known = this.#cache.get(key);
    if (known && (known.s !== "unknown" || known.b >= budgets.cvc5)) {
      this.solverStats.cacheHits.lift++;
      metrics.cacheHits.inc({ target: this.target, kind: "lift" });
      return false;
    }
    this.solverCalls++;
    this.solverStats.lifts.n++;
    const t = performance.now();
    let r: SolveResult;
    try {
      r = await solver.check(decls, core, [], { timeoutMs: budgets.z3, budgets });
    } catch {
      this.solverStats.lifts.ms += performance.now() - t;
      this.#noteQuery("error", undefined, "lift", performance.now() - t);
      return false;
    }
    this.solverStats.lifts.ms += performance.now() - t;
    this.#noteQuery(r.status, r.solver, "lift", performance.now() - t);
    if (r.status !== "unsat") {
      this.#cache.set(key, r.status === "sat" ? { s: "sat", m: {} } : { s: "unknown", b: budgets.cvc5 });
      return false;
    }
    this.solverStats.lifts.proven++;
    this.#cache.addCore(scoped(r.core?.length ? r.core : core));
    return true;
  }

  #noteQuery(outcome: SolveOutcome, solver: string | undefined, tier: string, ms: number): void {
    const st = this.solverStats;
    st.calls++;
    st.ms += ms;
    st.byOutcome[outcome].n++;
    st.byOutcome[outcome].ms += ms;
    const t = (st.byTier[tier] ??= { n: 0, ms: 0, sat: 0 });
    t.n++;
    t.ms += ms;
    if (outcome === "sat") t.sat++;
    const item = this.#charge.getStore();
    if (item) {
      const c = this.itemCosts.get(item.id) ?? { ms: 0, calls: 0, noMs: 0 };
      c.ms += ms;
      // time that gave no model to run (a proof or a lift never does)
      if (outcome !== "sat" || tier === "prove" || tier === "lift") c.noMs += ms;
      c.calls++;
      this.itemCosts.set(item.id, c);
    }
    metrics.queries.inc({ target: this.target, solver: solver ?? "none", outcome, tier });
  }

  /** an input satisfying the assumptions alone */
  async #solveSeed(): Promise<RunInput | null> {
    if (!this.assumptions.length) return this.defaultInput();
    const r = (await this.#query([], [], this.opts.numberSort, [])).fresh;
    return r instanceof Map ? applyModel(this.defaultInput(), this.schema, r) : null;
  }

  /** Asks Z3 for an input reaching `item`; returns the new input or null. */
  async solve(item: FrontierItem): Promise<RunInput | null> {
    return (await this.#plan(item))?.input ?? null;
  }

  /**
   * Solves for `item`. When a suspended state lies on the item's path, the
   * same query also tries (incrementally) to keep that state's pins and
   * input structure; if that holds, the run resumes from the state.
   */
  /**
   * Constraint independence: the prefix constraints and assumptions
   * transitively sharing input variables with the target branch, and those
   * variables. The rest can be dropped: only variables the kept constraints
   * mention take model values, the others keep the base run's values, which
   * satisfy the dropped constraints.
   */
  #slice(
    targetVars: ReadonlySet<string>,
    all: PathAtom[],
    keepAll = false,
  ): { atoms: PathAtom[]; assumptions: Assumption[]; vars: Set<string> } {
    const assumptionVars = this.assumptions.map((a) => new Set(a.compiled.vars.map((v) => v.name)));
    if (!this.opts.slice || keepAll) {
      const vars = new Set([...targetVars, ...all.flatMap((x) => [...x.vars]), ...assumptionVars.flatMap((x) => [...x])]);
      return { atoms: all, assumptions: this.assumptions, vars };
    }
    // union-find over variable names
    const parent = new Map<string, string>();
    const find = (x: string): string => {
      let r = x;
      for (let p = parent.get(r); p !== undefined && p !== r; p = parent.get(r)) r = p;
      if (!parent.has(r)) parent.set(r, r);
      for (let y = x; y !== r; ) {
        const next = parent.get(y)!;
        parent.set(y, r);
        y = next;
      }
      return r;
    };
    const union = (vs: Iterable<string>) => {
      let first: string | undefined;
      for (const v of vs) {
        const r = find(v);
        if (first === undefined) first = r;
        else if (r !== first) parent.set(r, first);
      }
    };
    union(targetVars);
    for (const x of all) union(x.vars);
    for (const vs of assumptionVars) union(vs);
    const anyOf = (vs: ReadonlySet<string>) => vs.values().next().value as string | undefined;
    const t = anyOf(targetVars);
    const root = t === undefined ? undefined : find(t);
    const connected = (vs: ReadonlySet<string>) => {
      const v = anyOf(vs);
      return v !== undefined && root !== undefined && find(v) === root;
    };
    const vars = new Set<string>();
    if (root !== undefined) for (const v of parent.keys()) if (find(v) === root) vars.add(v);
    return {
      atoms: all.filter((x) => connected(x.vars)),
      assumptions: this.assumptions.filter((_, i) => connected(assumptionVars[i]!)),
      vars,
    };
  }

  #bvFor(solver: SmtSolver): SmtSolver {
    let s = this.#bvSolvers.get(solver);
    if (!s) {
      s = createBvSolver({ timeoutMs: this.opts.solverTimeoutMs, unsatCores: this.opts.unsatCores });
      this.#bvSolvers.set(solver, s);
    }
    return s;
  }

  #solverFor(worker: number): SmtSolver {
    while (this.#solvers.length <= worker) {
      this.#solvers.push(createSolver({ timeoutMs: this.opts.solverTimeoutMs, unsatCores: this.opts.unsatCores }));
    }
    return this.#solvers[worker]!;
  }

  #plan(item: FrontierItem, solver: SmtSolver = this.#solver, mode: SolveMode = "full"): Promise<Plan | null> {
    return this.#charge.run(item, () => this.#planItem(item, solver, mode));
  }

  async #planItem(item: FrontierItem, solver: SmtSolver, mode: SolveMode): Promise<Plan | null> {
    if (this.opts.quickTimeoutMs <= 0) mode = "full";
    const base = this.runs[item.fromRun]!;
    const sym = base.sym;
    if (!sym) {
      item.status = "unsupported";
      return null;
    }
    // the full budget after the medium one gave up
    const lastRung = item.status === "deferred" && item.rung === 2;
    // auto mode keeps sampling fresh runs (first few items, then every
    // AUTO_PROBE_EVERY-th) so both run-time averages see the same load
    let probe = false;
    if (this.opts.resume === "auto" && this.#resumeActive()) {
      probe = this.#freshRuns < AUTO_FRESH_SAMPLES || ++this.#autoTick % AUTO_PROBE_EVERY === 0;
    }
    const st = this.#resumeActive() && !probe ? this.#nearestState(item.node) : undefined;
    const stRun = st ? this.runs[st.run] : undefined;
    const ssym = stRun?.sym;
    const pins = ssym && st ? (ssym.pins ?? []).filter(([at]) => at <= st.depth).map(([, n]) => n) : [];

    // bitwise constraints are only tractable as bit-vectors
    const roots = sym.trace.slice(0, item.depth + 1).map((t) => t[3]);
    const bitwise = usesBitwise(sym, roots) || (ssym ? usesBitwise(ssym, pins) : false);
    const sort: NumberSort = this.opts.numberSort === "Int" && bitwise ? "BV" : this.opts.numberSort;
    const tr = this.#translator(base, sort);

    const target = tr.branch(sym.trace[item.depth]![3], item.dir);
    if (!target) {
      this.#noteUntranslatable(tr, sym.trace[item.depth]!);
      item.status = "unsupported";
      return null;
    }
    const all: PathAtom[] = [];
    for (let i = 0; i < item.depth; i++) {
      const [, , , node, taken] = sym.trace[i]!;
      const c = tr.branch(node, taken === 1);
      if (c) all.push({ c, vars: tr.varsOf(node), node, taken: taken === 1 });
      else this.#noteUntranslatable(tr, sym.trace[i]!);
    }
    const targetNode = sym.trace[item.depth]![3];
    const targetVars = tr.varsOf(targetNode);
    // A resume layer pins the state's values, which may involve variables
    // whose prefix constraints slicing would drop: resume queries keep them.
    const sliced = this.#slice(targetVars, all, !!st);
    const prefix = sliced.atoms.map((a) => a.c);
    this.solverStats.assertsFull += all.length + 1;
    this.solverStats.assertsSliced += prefix.length + 1;
    metrics.queryAssertions.observe({ target: this.target, stage: "full" }, all.length + 1);
    metrics.queryAssertions.observe({ target: this.target, stage: "sliced" }, prefix.length + 1);
    const vars: SymVar[] = sym.vars.filter((v) => sliced.vars.has(v.name));

    // resume layer: the state's pins and input structure stay as they were
    let resumeExtra: string[] | undefined;
    let resumeTr: SmtTranslator | undefined;
    const before = ssym && st ? ssym.vars.filter((v) => (v.at ?? 0) <= st.depth) : [];
    if (st && stRun && ssym) {
      const trS = this.#translator(stRun, sort);
      // null: a pin we cannot express, so resuming would be unsound
      const extra = trS.pins(pins);
      if (extra) {
        for (const v of before) {
          if (isStructuralVar(this.schema, v.name)) extra.push(`(= ${smtVarName(v.name)} ${literalFor(v.kind, v.concrete, sort)})`);
        }
        resumeExtra = extra;
        resumeTr = trS;
        const declared = new Set(vars.map((v) => v.name));
        for (const v of ssym.vars) {
          if (declared.has(v.name)) continue;
          declared.add(v.name);
          vars.push(v);
        }
      }
    }

    // auxiliary constants the pins of the resume layer use
    const auxR = resumeTr && resumeExtra ? resumeTr.auxFor(resumeExtra) : { decls: [], defs: [] };
    if (resumeExtra) resumeExtra.push(...auxR.defs);
    // Taint-guided concretization: variables under number-to-string
    // conversions are pinned to their current values first; if that fails
    // the full query decides; if that gives up, only the target branch's own
    // variables stay free. A pinned unsat proves nothing.
    const byVar = new Map(sym.vars.map((v) => [v.name, v]));
    const pin = (names: Iterable<string>) => {
      const pins: Pin[] = [];
      for (const n of names) {
        const v = byVar.get(n);
        if (!v || !sliced.vars.has(n)) continue;
        const lit = pinLiteral(v.kind, v.concrete, sort);
        const value = runValue(v.kind, v.concrete);
        if (lit && value !== undefined) pins.push({ c: `(= ${smtVarName(n)} ${lit})`, name: n, value });
      }
      return pins;
    };
    const targetAtom: PathAtom = { c: target, vars: targetVars, node: targetNode, taken: item.dir };
    const hard = this.opts.concretize ? pin(tr.hardVarsOf([targetNode, ...sliced.atoms.map((a) => a.node)])) : [];
    const nonTarget = this.opts.concretize ? pin([...sliced.vars].filter((n) => !targetVars.has(n))) : [];
    const attempts: { pins: Pin[]; reason?: string }[] = [];
    if (hard.length) attempts.push({ pins: hard, reason: "hard" });
    attempts.push({ pins: [] });
    // bit-vector queries have no refinements
    const refining = this.opts.refine && sort !== "BV";
    const opaque = this.#opaqueVars(sliced.assumptions, base.input, sort);
    const near = this.#near(sym.vars);
    /** the current attempt's pins: a query with one proves nothing by being unsat */
    let pinning = new Set<string>();
    /** the solver on these constraints: all variables when resuming, else the ones they use */
    const ask = (constraints: string[], used: ReadonlySet<string> | undefined, extra: string[] = [], narrowed: Hint[] = []) => {
      const pinned = [...constraints, ...extra].some((c) => pinning.has(c));
      const aux = tr.auxFor(constraints);
      const qvars = used && !resumeExtra ? vars.filter((v) => used.has(v.name) || opaque.has(v.name)) : vars;
      const decls = [...qvars.map((v) => this.#declare(v, sort)), ...new Set([...aux.decls, ...auxR.decls])];
      // a range follows from its constraints and the variables' domains
      const domains = narrowed.length ? qvars.flatMap((v) => this.#domain(v, sort)) : [];
      const hints = narrowed.map((h) => ({ ...h, from: [...h.from, ...domains] }));
      const all = [...constraints, ...aux.defs, ...extra];
      return this.#query(qvars, decls, sort, all, resumeExtra, sliced.assumptions, solver, mode, hints, near, pinned);
    };
    let q!: QueryResult;
    /** unsat without relying on pins */
    let proven = false;
    let sent = prefix.length + 1;
    for (let i = 0; i < attempts.length; i++) {
      const a = attempts[i]!;
      pinning = new Set(a.pins.map((p) => p.c));
      if (a.reason) {
        this.solverStats.concretized++;
        metrics.concretized.inc({ target: this.target, reason: a.reason });
      }
      if (refining) {
        const o = await this.#refine(
          {
            tr, atoms: [...sliced.atoms, targetAtom], pins: a.pins, opaque, minimizeOnly: !!st,
            vars: this.#refineVars(vars, sort, sliced.assumptions),
          },
          (s) => ask(s.constraints, s.vars, [], s.narrowed),
        );
        q = o.result;
        sent = o.sent;
        proven = o.proof && q.fresh === "unsat";
        if (proven) break;
      } else q = await ask([...prefix, target], undefined, a.pins.map((p) => p.c));
      if (q.fresh instanceof Map || q.fresh === "error") break;
      // the query gave up: retry with only the target's variables free (in
      // the second pass, once per item)
      else if (!a.reason && q.fresh === "unknown" && nonTarget.length && mode !== "quick" && !lastRung) {
        attempts.push({ pins: nonTarget, reason: "unknown" });
      }
    }
    this.solverStats.assertsRefined += sent;
    metrics.queryAssertions.observe({ target: this.target, stage: "refined" }, sent);
    if (!proven && (q.fresh === "unsat" || q.fresh === "scope") && attempts[attempts.length - 1]!.reason) q = { fresh: "unknown" };
    if (q.resume && st) {
      const input = applyModel(base.input, this.schema, q.resume);
      const values: Record<string, unknown> = {};
      for (const v of before) {
        const val = valueOfVar(input, this.schema, v.name);
        if (val !== undefined) values[v.name] = val;
      }
      return { input, resume: { state: st, vars: values } };
    }
    if (q.fresh instanceof Map) {
      if (st) {
        this.resumeStats.fallbacks++;
        metrics.resumes.inc({ target: this.target, result: "fallback" });
      }
      return { input: applyModel(base.input, this.schema, q.fresh) };
    }
    item.status =
      q.fresh === "error"
        ? "unsupported"
        : q.fresh === "unsat"
          ? "infeasible"
          : mode === "full"
            ? "unknown"
            : "deferred";
    if (item.status === "deferred") {
      this.everDeferred.add(item.id);
      item.rung = mode === "medium" ? 2 : undefined;
      if (mode === "medium") this.solverStats.deferredAgain++;
      else this.solverStats.deferred++;
      metrics.deferred.inc({ target: this.target, budget: mode });
    }
    if (this.assumptions.length && q.fresh !== "error") item.blockedBy = this.assumptions.map((a) => a.id);
    if (q.fresh === "error") return null;
    const free = await this.#loopFree(item, base, tr, sort, targetAtom, solver, q.fresh === "unsat");
    if (free === "infeasible") item.status = "infeasible";
    if (free) return free === "infeasible" ? null : free;
    return this.#optimistic(item, base, tr, sort, targetNode, target, solver);
  }

  /** the loops branch `site`, going `taken`, lies in */
  #loopsAt(site: string, taken: boolean): LoopAt[] {
    const src = Session.#siteSource(site);
    if (!src) return [];
    let list = this.#loopsByFile.get(src.file);
    if (!list) {
      try {
        list = staticLoops(src.file);
      } catch {
        list = [];
      }
      this.#loopsByFile.set(src.file, list);
    }
    return loopsAt(list, src.file, src.line, src.column, taken);
  }

  /**
   * When the full query fails, the side may still be reachable with other
   * iterations of the loops on the path: asks without their conditions
   * (loops.ts). Unsat proves the item infeasible; a model is only a
   * candidate, run as a plain input. Undefined if neither (or there was
   * nothing to leave out).
   */
  async #loopFree(
    item: FrontierItem,
    base: RunRecord,
    tr: SmtTranslator,
    sort: NumberSort,
    target: PathAtom,
    solver: SmtSolver,
    settled: boolean,
  ): Promise<Plan | "infeasible" | undefined> {
    const side = `${item.site}|${item.dir}`;
    const tries = this.#loopTries.get(side) ?? 0;
    if (!this.opts.loopFree || tries >= LOOP_TRIES || this.sites.get(item.site)?.covered[item.dir ? 1 : 0]) return undefined;
    const sym = base.sym!;
    const spans = findLoops(item.depth, (i) =>
      this.#loopsAt(base.decisions[i]![0], i < item.depth ? base.decisions[i]![1] : item.dir),
    );
    if (!spans.length) return undefined;
    const looped = loopEntries(spans);
    const all: PathAtom[] = [];
    const rest: PathAtom[] = [];
    for (let i = 0; i < item.depth; i++) {
      const [, , , node, taken] = sym.trace[i]!;
      const c = tr.branch(node, taken === 1);
      if (!c) continue;
      const atom = { c, vars: tr.varsOf(node), node, taken: taken === 1 };
      all.push(atom);
      if (!looped.has(i)) rest.push(atom);
    }
    const sliced = this.#slice(target.vars, rest);
    // no loop condition bears on the target: this is the query that failed
    if (this.#slice(target.vars, all).atoms.length === sliced.atoms.length) return undefined;
    this.#loopTries.set(side, tries + 1);

    const ask = (constraints: string[], used: ReadonlySet<string>) => {
      const vars = sym.vars.filter((v) => used.has(v.name));
      const aux = tr.auxFor(constraints);
      const decls = [...vars.map((v) => this.#declare(v, sort)), ...aux.decls];
      const near = this.#near(sym.vars);
      return this.#query(vars, decls, sort, [...constraints, ...aux.defs], undefined, sliced.assumptions, solver, "quick", [], near);
    };
    const atoms = [...sliced.atoms, target];
    const opaque = this.#opaqueVars(sliced.assumptions, base.input, sort);
    const vars = sym.vars.filter((v) => sliced.vars.has(v.name));
    const q =
      this.opts.refine && sort !== "BV"
        ? (
            await this.#refine(
              { tr, atoms, pins: [], opaque, vars: this.#refineVars(vars, sort, sliced.assumptions), minimizeOnly: false },
              (s) => ask(s.constraints, new Set([...s.vars, ...opaque])),
            )
          ).result
        : await ask(atoms.map((a) => a.c), sliced.vars);
    const stats = this.solverStats.loopFree;
    stats.tried++;
    metrics.loopFree.inc({ target: this.target, result: q.fresh instanceof Map ? "sat" : q.fresh });
    if (q.fresh === "unsat") {
      if (!settled) stats.proofs++;
      return "infeasible";
    }
    if (!(q.fresh instanceof Map)) return undefined;
    stats.sat++;
    return { input: applyModel(base.input, this.schema, q.fresh), optimistic: true, loopFree: true };
  }

  /** an optimistic run is a plain run: what it did for the item it came from */
  #judgeOptimistic(item: FrontierItem, plan: Plan, rec: RunRecord): void {
    if (!plan.optimistic) return;
    if (item.status !== "infeasible" && this.#reached(rec, item)) item.status = "seen";
    if (plan.loopFree && rec.decisions.some(([site, dir]) => site === item.site && dir === item.dir)) {
      this.solverStats.loopFree.reached++;
      metrics.loopFreeReached.inc({ target: this.target });
    }
  }

  /**
   * Optimistic solving (QSYM, Kirenenko): when the full query is unsat or
   * gives up, a model of the flipped branch alone, run as a plain input. It
   * may not follow the item's prefix (after unsat it cannot), but it reaches
   * the branch's other side from somewhere else often enough to be worth one
   * run per side. If even the branch alone is unsat, so is every query
   * containing it: the item is infeasible.
   */
  async #optimistic(
    item: FrontierItem,
    base: RunRecord,
    tr: SmtTranslator,
    sort: NumberSort,
    targetNode: number,
    target: string,
    solver: SmtSolver,
  ): Promise<Plan | null> {
    const side = `${item.site}|${item.dir}`;
    if (!this.opts.optimistic || this.#optimisticTried.has(side) || this.sites.get(item.site)?.covered[item.dir ? 1 : 0]) return null;
    this.#optimisticTried.add(side);
    const targetVars = tr.varsOf(targetNode);
    const sliced = this.#slice(targetVars, []);
    const vars: SymVar[] = base.sym!.vars.filter((v) => sliced.vars.has(v.name));
    const ask = () => {
      const aux = tr.auxFor([target]);
      const decls = [...vars.map((v) => this.#declare(v, sort)), ...aux.decls];
      const near = this.#near(base.sym!.vars);
      return this.#query(vars, decls, sort, [target, ...aux.defs], undefined, sliced.assumptions, solver, "quick", [], near);
    };
    const atom: PathAtom = { c: target, vars: targetVars, node: targetNode, taken: item.dir };
    const opaque = this.#opaqueVars(sliced.assumptions, base.input, sort);
    const q =
      this.opts.refine && sort !== "BV"
        ? (await this.#refine(
            { tr, atoms: [atom], pins: [], opaque, vars: this.#refineVars(vars, sort, sliced.assumptions), minimizeOnly: false },
            ask,
          )).result
        : await ask();
    metrics.optimistic.inc({ target: this.target, result: q.fresh instanceof Map ? "sat" : q.fresh });
    if (q.fresh === "unsat") {
      item.status = "infeasible";
      return null;
    }
    if (!(q.fresh instanceof Map)) return null;
    this.solverStats.optimistic++;
    return { input: applyModel(base.input, this.schema, q.fresh), optimistic: true };
  }

  /**
   * With seeds, a base run's values may lie outside the tiers' size bounds
   * (a long string, a large number): its queries' bounds widen to hold them,
   * or no path through them could be solved.
   */
  #near(vars: SymVar[]): Map<string, ModelValue> | undefined {
    if (!this.#seeded) return undefined;
    const out = new Map<string, ModelValue>();
    for (const v of vars) {
      const value = runValue(v.kind, v.concrete);
      if (value !== undefined) out.set(v.name, value);
    }
    return out;
  }

  /** what the refinement pass knows about each variable */
  #refineVars(vars: SymVar[], sort: NumberSort, assumptions: Assumption[]): Map<string, RefineVar> {
    const assumed = assumptions.flatMap((a) => a.compiled.atoms(sort) ?? []);
    return new Map(
      vars.map((v) => {
        const role = nodeForVar(this.schema, v.name)?.path.role;
        let domain = this.#domainOf(v, sort);
        const kinds = v.kind === SymKind.STR ? ["str", "len"] : v.kind === SymKind.BOOL ? ["bool"] : ["num"];
        const facts = assumed.filter((a) => a.v === v.name && kinds.includes(a.kind));
        if (facts.length) domain = { ...domain, atoms: [...(domain?.atoms ?? []), ...facts] };
        return [
          v.name,
          {
            name: v.name,
            kind: v.kind,
            concrete: runValue(v.kind, v.concrete),
            ...(domain ? { domain } : {}),
            // a length's, size's or time's domain is its bound
            bound: role === "length" || role === "size" || role === "time" ? Infinity : this.opts.numberBound,
          },
        ];
      }),
    );
  }

  /**
   * Variables of assumptions the refinement pass cannot take into account by
   * itself: the assumption is more than facts about single variables, or the
   * run the query starts from does not satisfy it, so the solver must.
   */
  #opaqueVars(assumptions: Assumption[], input: RunInput, sort: NumberSort): Set<string> {
    const out = new Set<string>();
    for (const a of assumptions) {
      const atoms = a.compiled.atoms(sort);
      for (const v of a.compiled.vars) {
        const value = valueOfVar(input, this.schema, v.name);
        const kind = Session.#assumptionVar(v).kind;
        const ref = createRef(kind, sort === "Int");
        const holds = atoms && value !== undefined && atoms.every((x) => x.v !== v.name || meet(ref, x)) && satisfies(ref, value);
        if (!holds) out.add(v.name);
      }
    }
    return out;
  }

  /** refineSolve with this session's candidate models and round budget, counted */
  async #refine(q: RefineQuery, ask: (s: Selection) => Promise<QueryResult>): Promise<RefineOutcome> {
    const o = await refineSolve(
      q,
      async (s) => {
        const r = await ask(s);
        if (r.fresh instanceof Map && r.fresh.size && this.opts.refineCandidates > 0) {
          this.#models.push(r.fresh);
          if (this.#models.length > this.opts.refineCandidates) this.#models.shift();
        }
        return r;
      },
      {
        rounds: this.#rounds.rounds, models: this.#models, seeds: this.#seedModels, hints: this.opts.refineHints && this.opts.bv,
        search: this.opts.search === "off" ? undefined : { mode: this.opts.search, maxMs: this.opts.searchMs, maxEvals: 20_000 },
      },
    );
    if (o.rounds) this.#rounds.note(o.stage !== "fallback");
    this.#noteRefine(o);
    return o;
  }

  #noteRefine(o: RefineOutcome): void {
    const st = this.solverStats.refine;
    const t = { target: this.target };
    const fresh = o.result.fresh;
    const outcome = fresh instanceof Map ? "sat" : fresh;
    st.queries++;
    st.ms += o.ms;
    st.stageMs[o.stage] += o.ms;
    for (const k of PHASES) st.phaseMs[k] += o.phaseMs[k];
    metrics.refineSeconds.observe(t, o.ms / 1000);
    st.byStage[o.stage]++;
    metrics.refineResolved.inc({ ...t, stage: o.stage, outcome });
    const solverFree = o.stage === "refine" || o.stage === "relate" || o.stage === "abstract" || o.stage === "guess";
    if (solverFree && (outcome === "sat" || outcome === "unsat")) {
      st.decided[outcome]++;
      const calls = this.solverStats.byOutcome[outcome];
      if (calls.n) st.solverMsAvoided += calls.ms / calls.n;
      metrics.refineDecided.inc({ ...t, outcome });
    }
    if (o.rounds) {
      for (let i = st.lazyRounds.length; i <= o.rounds; i++) st.lazyRounds.push(0);
      st.lazyRounds[o.rounds]!++;
      metrics.refineLazyRounds.observe(t, o.rounds);
      if (o.stage === "lazy" && outcome === "unsat") st.lazyUnsat++;
    }
    if (o.candidate) st.candidateHits[o.candidate]++;
    if (o.candidate === "seed") metrics.seedAnswers.inc(t);
    st.roundsK = this.#rounds.rounds;
    st.atoms.precise += o.precise;
    st.atoms.unknown += o.unknownOps.length;
    metrics.refineAtoms.inc({ ...t, class: "precise" }, o.precise);
    metrics.refineAtoms.inc({ ...t, class: "unknown" }, o.unknownOps.length);
    for (const op of o.unknownOps) {
      const name = opName(op);
      st.unknownByOp[name] = (st.unknownByOp[name] ?? 0) + 1;
      metrics.refineUnknownAtoms.inc({ ...t, op: name });
    }
    st.evalInconclusive += o.inconclusive.length;
    for (const op of o.inconclusive) metrics.refineEvalInconclusive.inc({ ...t, op: opName(op) });
    st.staticVars += o.staticVars;
    metrics.refineStaticVars.inc(t, o.staticVars);
    st.witnessFailed += o.witnessFailed;
    metrics.refineWitnessFailures.inc(t, o.witnessFailed);
    st.atomsDropped += o.dropped;
    metrics.refineAtomsDropped.inc(t, o.dropped);
    st.atomsEntailed += o.entailed;
    metrics.refineAtomsEntailed.inc(t, o.entailed);
    st.withheld += o.withheld;
    metrics.refineAtomsWithheld.inc(t, o.withheld);
    if (o.search) {
      const s = st.search;
      s.tried++;
      s[o.search.end === "solved" ? "solved" : o.search.end]++;
      s.evals += o.search.evals;
      s.ms += o.search.ms;
      if (o.search.blocked !== undefined) {
        const name = opName(o.search.blocked);
        st.searchBlockedBy[name] = (st.searchBlockedBy[name] ?? 0) + 1;
      }
    }
  }

  /** what every model must satisfy: literal unions, array lengths, declared refinements */
  #domainOf(v: VarLike, sort: NumberSort): Domain | undefined {
    const base = this.#baseDomain(v, sort);
    const r = nodeForVar(this.schema, v.name);
    const kind = v.kind === SymKind.STR ? "string" : v.kind === SymKind.NUM ? "number" : undefined;
    // in a union, the declared type of the alternative this variable belongs to
    const node = r?.node.kind === "alts" ? r.node.alts.find((a) => a.kind === kind) : r?.node;
    if (!r || r.path.role !== "value" || !node || (node.kind !== "number" && node.kind !== "string") || node.kind !== kind) return base;
    let known = this.#declaredTerms.get(node);
    if (!known) this.#declaredTerms.set(node, (known = new Map()));
    const key = `${sort} ${v.name}`;
    if (!known.has(key)) known.set(key, declaredFor(node, v.name, sort));
    const d = known.get(key);
    return d ? { ...base, smt: d.smt, atoms: d.atoms, ...(d.opaque ? { opaque: true } : {}) } : base;
  }

  #baseDomain(v: VarLike, sort: NumberSort): Domain | undefined {
    const r = nodeForVar(this.schema, v.name);
    if (!r) return undefined;
    if (r.path.role === "length" && r.node.kind === "array") return { lo: r.node.minLength ?? 0, hi: r.node.maxLength };
    if (r.path.role === "size" && (r.node.kind === "map" || r.node.kind === "set")) return { lo: 0, hi: r.node.maxLength };
    if (r.path.role === "time") return { lo: -MAX_TIME, hi: MAX_TIME };
    if (r.path.role === "alt" && r.node.kind === "alts") return { lo: 0, hi: r.node.alts.length - 1 };
    if (r.path.role !== "value") return undefined;
    let node = r.node;
    if (node.kind === "alts") {
      // the alternative this run's variable belongs to
      const want = v.kind === SymKind.BOOL ? "boolean" : v.kind === SymKind.STR ? "string" : "number";
      const alt = node.alts.find((a) => a.kind === want);
      if (!alt) return undefined;
      node = alt;
    }
    if (node.kind === "string") return node.literals?.length ? { oneOf: node.literals } : undefined;
    if (node.kind !== "number" || !node.literals?.length) return undefined;
    // fractional literals have no Int/BV encoding; leave such domains open
    if (sort !== "Real" && !node.literals.every(Number.isInteger)) return undefined;
    return { oneOf: node.literals };
  }

  /** #domainOf as assertions */
  #domain(v: VarLike, sort: NumberSort): string[] {
    const d = this.#domainOf(v, sort);
    if (!d) return [];
    const name = smtVarName(v.name);
    const lit = (x: ModelValue) =>
      typeof x === "string" ? strLit(x) : sort === "BV" ? numBV(x as number) : numInt(x as number, sort);
    const declared = d.smt ?? [];
    if (d.oneOf) return [`(or ${d.oneOf.map((x) => `(= ${name} ${lit(x)})`).join(" ")})`, ...declared];
    if (d.lo === undefined) return declared;
    const [ge, le] = sort === "BV" ? ["bvsge", "bvsle"] : [">=", "<="];
    return [`(${ge} ${name} ${lit(d.lo)})`, `(${le} ${name} ${lit(d.hi!)})`, ...declared];
  }

  /** is every value in the hint's range beyond the tier's bounds (widened to `near`) */
  #outside(h: Hint, tier: "tiny" | "small", near?: ModelValue): boolean {
    const number = typeof near === "number" ? near : 0;
    const role = h.kind === "num" ? nodeForVar(this.schema, h.name)?.path.role : undefined;
    if (role === "length" || role === "size") return tier === "tiny" && h.lo > Math.max(TINY.arrayLen, number);
    if (role === "time") return h.lo > Math.max(SMALL_TIME.hi, number) || h.hi < Math.min(SMALL_TIME.lo, number);
    if (h.kind === "len") {
      const widened = typeof near === "string" ? Math.min(near.length, SEED_STR_LEN) : 0;
      return h.lo > Math.max(tier === "tiny" ? TINY.strLen : SMALL.strLen, widened);
    }
    // numbers are bounded alike in both
    const b = Math.max(SMALL.number, Math.abs(number));
    return h.lo > b || h.hi < -b;
  }

  /** size limits per solver tier, widened to hold `near` */
  #bounds(v: VarLike, sort: NumberSort, tier: Tier, near?: ModelValue, narrowed: Hint[] = []): string[] {
    const name = smtVarName(v.name);
    if (v.kind === SymKind.STR) {
      const t = tier === "large" ? LARGE : SMALL;
      let len = tier === "tiny" ? TINY.strLen : tier === "large" && this.opts.bv ? largeLength(v.name, narrowed) : t.strLen;
      let [lo, hi] = t.chars as [string, string];
      if (typeof near === "string") {
        len = Math.max(len, Math.min(near.length, tier === "large" && !this.opts.bv ? LARGE.strLen : SEED_STR_LEN));
        let min = smtCharCode(lo);
        let max = smtCharCode(hi);
        for (let i = 0; i < Math.min(near.length, LARGE.strLen); i++) {
          const c = near.charCodeAt(i);
          if (c < min) lo = `\\u{${(min = c).toString(16)}}`;
          if (c > max) hi = `\\u{${(max = c).toString(16)}}`;
        }
      }
      return [`(<= (str.len ${name}) ${len})`, `(str.in_re ${name} (re.* (re.range "${lo}" "${hi}")))`];
    }
    if (v.kind === SymKind.NUM) {
      const role = nodeForVar(this.schema, v.name)?.path.role;
      if (role === "time") {
        // the large tier has the domain only: every time a Date can hold
        if (tier === "large") return [];
        const value = typeof near === "number" ? near : 0;
        const [lo, hi] = [Math.min(SMALL_TIME.lo, value), Math.max(SMALL_TIME.hi, value)];
        const le = sort === "BV" ? "bvsle" : "<=";
        const lit = (n: number) => (sort === "BV" ? numBV(n) : numInt(n, sort));
        return [`(and (${le} ${lit(lo)} ${name}) (${le} ${name} ${lit(hi)}))`];
      }
      if (role === "length" || role === "size") {
        // a tier bound, not a domain: a core with it holds only in this tier
        if (tier !== "tiny") return [];
        const len = typeof near === "number" ? Math.max(TINY.arrayLen, near) : TINY.arrayLen;
        return sort === "BV" ? [`(bvsle ${name} ${numBV(len)})`] : [`(<= ${name} ${numInt(len, sort)})`];
      }
      let b = tier === "large" ? this.opts.numberBound : SMALL.number;
      if (typeof near === "number" && Math.abs(near) > b && Math.abs(near) <= Number.MAX_SAFE_INTEGER) b = Math.ceil(Math.abs(near));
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

  /** branches the harness takes while it builds inputs (see bundle.ts) */
  #isHarnessSite(site: string): boolean {
    const file = this.sites.get(site)?.source?.file ?? "";
    return decodeURIComponent(file).endsWith("<harness>");
  }

  /** branches in dependencies and shims rank below the target's own code */
  #isLibrarySite(site: string): boolean {
    const known = this.#librarySites.get(site);
    if (known !== undefined) return known;
    const info = this.sites.get(site);
    const lib = !!info?.source && (info.source.file.includes("/node_modules/") || info.source.file.startsWith(SHIMS_DIR));
    // a site is registered once, with its source
    if (info) this.#librarySites.set(site, lib);
    return lib;
  }

  /** the static branch a site belongs to (same file and line, nearest column) */
  #staticBranch(site: string): StaticBranch | undefined {
    const src = this.sites.get(site)?.source;
    if (!src) return undefined;
    let list = this.#staticByFile.get(src.file);
    if (!list) {
      try {
        list = staticBranches(src.file);
      } catch {
        list = [];
      }
      this.#staticByFile.set(src.file, list);
    }
    let best: StaticBranch | undefined;
    for (const b of list) {
      if (src.line < b.line || src.line > b.endLine) continue;
      if (!best || Math.abs(b.column - src.column) < Math.abs(best.column - src.column)) best = b;
    }
    return best;
  }

  /**
   * Static branches not yet covered on both sides inside the code that only
   * `dir` of `site` leads into: what flipping that side can open up.
   */
  #gain(site: string, dir: boolean, key = `${site}|${dir}`): number {
    if (this.#gainVersion !== this.#coveredSides) {
      this.#gainMemo.clear();
      this.#gainVersion = this.#coveredSides;
    }
    const hit = this.#gainMemo.get(key);
    if (hit !== undefined) return hit;
    let gain = 0;
    const b = this.#staticBranch(site);
    const range = b?.guards[dir ? 1 : 0];
    if (b && range) {
      const covered = new Map<number, [boolean, boolean]>();
      for (const s of this.sites.values()) {
        if (s.source?.file !== b.file) continue;
        const c = covered.get(s.source.line) ?? [false, false];
        covered.set(s.source.line, [c[0] || s.covered[0], c[1] || s.covered[1]]);
      }
      for (const x of this.#staticByFile.get(b.file) ?? []) {
        if (x.line < range[0] || x.line > range[1]) continue;
        const c = covered.get(x.line);
        if (!c || !c[0] || !c[1]) gain++;
      }
    }
    this.#gainMemo.set(key, gain);
    return gain;
  }

  #pick(
    strategy: Strategy,
    skipCovered = false,
    exclude?: Set<FrontierItem>,
    status: SideStatus = "open",
    rung?: Rung,
    stalled = false,
  ): FrontierItem | undefined {
    const sidesWith = this.#frontier.sidesWith(status);
    if (!sidesWith.size) return undefined;
    type Side = SideItems<Item>;
    const uncovered = (s: { site: string; dir: boolean }) => !this.sites.get(s.site)?.covered[s.dir ? 1 : 0];
    const lib = (s: Side) => (this.#isLibrarySite(s.site) ? 1 : 0);
    const capped = (s: Side) => ((this.sideAttempts.get(s.key) ?? 0) >= SIDE_ATTEMPTS ? 1 : 0);
    // A model's branch is a way to a new path of the target, but one of many: a
    // regex scanning a string has several per character. Past the sides that
    // are uncovered, its items come after the target's.
    const model = (s: Side) => (isModelSite(s.site) ? 1 : 0);
    // uncovered sides first, then the ones guarding more uncovered code
    const value = (s: Side) =>
      uncovered(s) ? [0, 0, capped(s), -this.#gain(s.site, s.dir, s.key)] : [1, model(s), capped(s), 0];
    // An item ranks by its branch side first, then on its own. A parser has
    // tens of thousands of items on a few hundred sides, so only the sides
    // with an item of this status are ranked, and only the items of the
    // best-ranked sides are compared.
    let rankSide: (s: Side) => number[] = () => [];
    let compare: (a: Item, b: Item) => number = (a, b) => a.depth - b.depth;
    if (strategy === "dfs") compare = (a, b) => b.depth - a.depth || b.id - a.id;
    else if (strategy === "bfs") compare = (a, b) => a.depth - b.depth || a.id - b.id;
    else if (strategy === "directed" && this.focus) {
      // distance in lines to the nearest not-fully-covered focus branch; a
      // cheap stand-in for control-flow distance
      const f = this.focus;
      const targets = this.#focusTargets();
      rankSide = (s) => {
        const src = this.sites.get(s.site)?.source;
        // calls away from the focus first, then lines away within the file
        let calls = 1e3;
        let lines = 1e6;
        if (src) {
          if (src.file === f.file && src.line >= f.startLine && src.line <= f.endLine) calls = lines = 0;
          else {
            calls = this.#focusCallDistance(src.file, src.line) ?? 1e3;
            if (src.file === f.file) lines = Math.min(...targets.map((t) => Math.abs(t - src.line)));
          }
        }
        return [calls, lines, lib(s), ...value(s)];
      };
    } else {
      rankSide = (s) => [lib(s), ...value(s)];
      if (this.opts.shapeGuidance && stalled) {
        // Coverage has stopped growing, and breadth first alone would now
        // enumerate a parser's inputs: among sides that are covered already,
        // extend first the inputs that recently took the target somewhere new
        // (an uncovered side is a goal of its own)
        const distance = (it: Item) => (uncovered(it.side) ? 0 : this.runs[it.fromRun]!.shapeDistance);
        compare = (a, b) => distance(a) - distance(b) || a.depth - b.depth;
      }
    }

    let ranked: { side: Side; rank: number[] }[] = [];
    for (const side of sidesWith) {
      if (skipCovered && !uncovered(side)) continue;
      ranked.push({ side, rank: rankSide(side) });
    }
    // The best rank first; sides of that rank share their items' comparison,
    // the earliest item winning a tie. If all of their items are left out
    // (one already in the batch, or of another rung), the next rank is tried.
    while (ranked.length) {
      let top = ranked[0]!.rank;
      for (const r of ranked) if (lexCompare(r.rank, top) < 0) top = r.rank;
      let best: Item | undefined;
      for (const r of ranked) {
        if (lexCompare(r.rank, top) !== 0) continue;
        for (const it of r.side.items(status)!) {
          if (exclude?.has(it) || (rung !== undefined && (it.rung ?? 1) !== rung)) continue;
          if (best) {
            const order = compare(it, best);
            if (order > 0 || (order === 0 && it.id > best.id)) continue;
          }
          best = it;
        }
      }
      if (best) return best;
      ranked = ranked.filter((r) => lexCompare(r.rank, top) !== 0);
    }
    return undefined;
  }

  /** no progress for a while, and nothing promising left */
  #plateaued(runsSince: number, triedSince: number, plateauRuns: number, hardPass: boolean): boolean {
    // failed items add no runs but cost solver time: a cap in items tried
    if (triedSince >= plateauRuns * 10) return true;
    if (runsSince < plateauRuns) return false;
    if (runsSince >= plateauRuns * 4) return true;
    // an item of an uncovered side that is open (or deferred, in the hard
    // pass) and whose side has attempts left
    const promising = (status: SideStatus) => {
      for (const side of this.#frontier.sidesWith(status)) {
        if (this.sites.get(side.site)?.covered[side.dir ? 1 : 0]) continue;
        if ((this.sideAttempts.get(side.key) ?? 0) < SIDE_ATTEMPTS) return true;
      }
      return false;
    };
    return !(promising("open") || (hardPass && promising("deferred")));
  }

  // ---- mutation ----------------------------------------------------------

  /**
   * Worth mutating: executed something first, or is where seeds start. Inputs
   * taken from tests and validation schemas need not satisfy assumptions, so
   * they are left out while there are any.
   */
  #isSeed(r: RunRecord): boolean {
    if (r.seed && this.assumptions.length) return false;
    return !!r.sym && (r.newEdges > 0 || r.id === this.#seedsFrom);
  }

  /**
   * The run to mutate next, among those that executed something first: the
   * more untaken sides its path passes (and the more those guard) and the
   * fewer mutants it had, the better; the newest among equals.
   */
  #pickSeed(): RunRecord | undefined {
    let best: RunRecord | undefined;
    let bestWeight = 0;
    for (let i = this.#seedsFrom; i < this.runs.length; i++) {
      const r = this.runs[i]!;
      if (!this.#isSeed(r)) continue;
      const weight = (1 + this.#untakenGain(r)) / (1 + (this.#mutantsOf.get(r.id) ?? 0) / SEED_HALF_LIFE);
      if (weight >= bestWeight) {
        best = r;
        bestWeight = weight;
      }
    }
    return best;
  }

  /**
   * What the sides a run's path passes without taking are worth: each one
   * still uncovered counts 1, and what it guards. A path has thousands of
   * decisions on a few hundred sides, so the sides are listed once per run,
   * and the sum is kept until coverage grows.
   */
  #untakenGain(r: RunRecord): number {
    let c = this.#untaken.get(r.id);
    if (!c) {
      const seen = new Set<string>();
      const sides: { site: string; dir: boolean; key: string }[] = [];
      for (const [site, taken] of r.decisions) {
        const key = `${site}|${!taken}`;
        if (seen.has(key)) continue;
        seen.add(key);
        sides.push({ site, dir: !taken, key });
      }
      c = { sides, version: -1, gain: 0 };
      this.#untaken.set(r.id, c);
    }
    if (c.version !== this.#coveredSides) {
      let gain = 0;
      for (const { site, dir, key } of c.sides) {
        if (this.sites.get(site)?.covered[dir ? 1 : 0]) continue;
        gain += 1 + this.#gain(site, dir, key);
      }
      c.gain = gain;
      c.version = this.#coveredSides;
    }
    return c.gain;
  }

  #constants(file: string): Constant[] {
    let list = this.#constantsByFile.get(file);
    if (!list) {
      try {
        list = file.includes("/node_modules/") || file.startsWith(SHIMS_DIR) ? [] : constants(file);
      } catch {
        list = [];
      }
      this.#constantsByFile.set(file, list);
    }
    return list;
  }

  /** constants to mutate `seed` with: those near what it ran into, and all */
  #dictionaries(seed: RunRecord): { near: Dictionary; all: Dictionary } {
    const dictionary = (values: Iterable<string | number>): Dictionary => {
      const unique = [...new Set(values)];
      return {
        strings: unique.filter((v): v is string => typeof v === "string" && v !== ""),
        numbers: unique.filter((v): v is number => typeof v === "number" && Number.isFinite(v)),
      };
    };
    // what its branches compared the input with
    const near: (string | number)[] = [...(seed.sym?.strs ?? [])];
    for (const n of seed.sym?.nodes ?? []) if (n && n[0] === SymOp.NUM) near.push(toNumber(n[4]));
    // and what is written next to the sides it did not take
    for (const [site, taken] of seed.decisions) {
      const s = this.sites.get(site);
      if (!s?.source || s.covered[taken ? 0 : 1]) continue;
      for (const c of this.#constants(s.source.file)) {
        if (Math.abs(c.line - s.source.line) <= NEAR_LINES) near.push(c.value);
      }
    }
    const all = this.sources().flatMap((f) => this.#constants(f).map((c) => c.value));
    return { near: dictionary(near), all: dictionary(all) };
  }

  /** the seed's input, with a slot for every mocked value its run read */
  #mutationBase(seed: RunRecord): RunInput {
    const base = structuredClone(seed.input);
    for (const v of seed.sym?.vars ?? []) {
      const root = parseVarName(v.name)?.root;
      if (root?.kind !== "mock") continue;
      const mock = this.schema.mocks?.find((m) => m.exportName === root.name);
      if (!mock) continue;
      const calls = (base.mocks[root.name] ??= []);
      while (calls.length <= root.call) calls.push(defaultValue(mock.returns));
    }
    return base;
  }

  /**
   * Runs one round of mutated inputs, untraced. One that executes a new
   * branch side or fails in a new way is run again traced, which adds it to
   * the tree like any other run. Returns how many mutants ran and how many
   * were kept. Which inputs a round runs depends on its size and the seed, not
   * on timing.
   */
  async #mutateRound(deadline: number, maxRuns: number): Promise<{ ran: number; kept: number }> {
    this.#rng ??= seededRng(this.opts.mutateSeed);
    const frozen = new Set(this.assumptions.flatMap((a) => a.compiled.vars.map((v) => v.name)));
    let ran = 0;
    let kept = 0;
    let hung = 0;
    for (let done = 0; done < MUTANTS_PER_ROUND; done += MUTANTS_PER_SEED) {
      if (hung >= MAX_HUNG_MUTANTS || performance.now() >= deadline || this.runs.length >= maxRuns) break;
      const seed = this.#pickSeed();
      if (!seed) break;
      this.#mutantsOf.set(seed.id, (this.#mutantsOf.get(seed.id) ?? 0) + MUTANTS_PER_SEED);
      const ctx: MutateContext = {
        schema: this.schema,
        ...this.#dictionaries(seed),
        others: this.runs.slice(this.#seedsFrom).filter((r) => this.#isSeed(r)).map((r) => r.input),
        frozen,
        rng: this.#rng,
      };
      const base = this.#mutationBase(seed);
      const batch: RunInput[] = [];
      for (let k = 0; k < MUTANTS_PER_SEED; k++) {
        const m = mutate(base, ctx);
        if (m) batch.push(m);
      }
      const results = await Promise.all(
        batch.map((m) => this.#pool.run({ ...m, concrete: true } as RunInput, { timeoutMs: this.opts.runTimeoutMs, checkpoints: [] })),
      );
      for (const [k, r] of results.entries()) {
        this.runMs += r.ms;
        this.mutationStats.run++;
        ran++;
        if (r.status === "timeout" || r.status === "hang") hung++;
        const fresh = (r.sym?.cov ?? []).filter((e) => !this.#edges.has(e));
        const failure = r.status !== "return" && !this.findingsByKey.has(this.#findingKey(r).key);
        const keep = (fresh.length > 0 || failure) && this.runs.length < maxRuns;
        metrics.mutants.inc({ target: this.target, result: keep ? "kept" : "dropped" });
        if (!keep) continue;
        kept++;
        this.mutationStats.kept++;
        await this.runInput(batch[k]!);
        // seen, even if the traced run went another way
        for (const e of fresh) this.#edges.add(e);
        this.mutationStats.edges = this.#edges.size;
      }
    }
    return { ran, kept };
  }

  // ---- exploring ---------------------------------------------------------

  /** Explores until the frontier is exhausted or a budget runs out. */
  async explore(o: ExploreOptions = {}): Promise<ExploreReport> {
    const strategy = o.strategy ?? (this.focus ? "directed" : "coverage");
    const maxRuns = o.maxRuns ?? 500;
    const timeMs = o.timeMs ?? 60_000;
    const t0 = performance.now();
    const runs0 = this.runs.length;
    const solver0 = this.solverCalls;
    const stats0 = structuredClone(this.solverStats);
    const runMs0 = this.runMs;
    const known = new Set([...this.findingsByKey.values()].filter((f) => f.firstRun >= 0).map((f) => f.key));
    let stopped: ExploreReport["stopped"] = "exhausted";

    await this.#seedFromSchemas();
    if (this.runs.every((r) => r.seed)) await this.runInput((await this.#solveSeed()) ?? this.defaultInput());
    const plateauRuns = o.plateauRuns ?? 50;
    let hardPass = o.hardPass ?? true;
    const env = process.env.CONCOLIC_HARD_PATIENCE;
    const patience = o.hardPassPatience ?? (env === "off" ? Infinity : Number(env) || HARD_PASS_PATIENCE);
    /** hard-pass items in a row that stayed unsolved */
    let hardFails = 0;
    let lastProgress = -1;
    // progress is measured in items tried: a failed one costs solver time
    // but adds no run
    let tried = 0;
    let progressAt = 0;
    let progressRun = this.runs.length;
    // Mutation starts once solving alone has stalled (see #plateaued), so
    // until then exploration is the same as without it. From there a round
    // comes every `every` solver items: sooner while rounds find things, later
    // while they do not. Where exploration would stop, one comes after every
    // item, until `idle` mutants in a row found nothing.
    const mutating = this.opts.mutate;
    const mutation0 = { ...this.mutationStats };
    let started = false;
    let every = ITEMS_PER_ROUND;
    let roundAt = 0;
    let found = false;
    let idle = 0;
    const start = () => {
      started = true;
      // the first round is due at once
      roundAt = tried - every;
    };
    const spent = () => idle >= (found ? DRY_AFTER_A_FIND : DRY_BEFORE_A_FIND) * plateauRuns;
    /** false when there was nothing to run */
    const round = async (): Promise<boolean> => {
      const { ran, kept } = await this.#mutateRound(t0 + timeMs, runs0 + maxRuns);
      every = kept ? Math.max(MIN_ITEMS_PER_ROUND, every >> 1) : Math.min(MAX_ITEMS_PER_ROUND, every * 2);
      roundAt = tried;
      found ||= kept > 0;
      idle = kept ? 0 : idle + ran;
      return ran > 0;
    };
    while (true) {
      if (this.runs.length - runs0 >= maxRuns) {
        stopped = "maxRuns";
        break;
      }
      if (performance.now() - t0 >= timeMs) {
        stopped = "time";
        break;
      }
      const progress = this.#coveredSides + this.findingsByKey.size;
      if (progress !== lastProgress) {
        lastProgress = progress;
        progressAt = tried;
        progressRun = this.runs.length;
      }
      const plateaued =
        (o.stopWhen === "plateau" || (mutating && !started)) &&
        this.#plateaued(this.runs.length - progressRun, tried - progressAt, plateauRuns, hardPass);
      /** only mutation may keep exploration going */
      const ending = plateaued && o.stopWhen === "plateau";
      if (ending) {
        const fr = this.focusReport();
        if (fr && fr.fullyCovered < fr.branches && (await this.#relax())) {
          progressAt = tried;
          progressRun = this.runs.length;
          continue;
        }
        if (this.#pendingUncovered() && this.#expandSeeds()) continue;
      }
      if (plateaued && mutating && !started) start();
      else if (ending && (!started || spent())) {
        stopped = "plateau";
        break;
      }
      // a batch of the best items, one per worker: solved and run at once,
      // recorded in pick order (so the outcome does not depend on timing)
      const room = Math.min(this.opts.workers, maxRuns - (this.runs.length - runs0));
      // Open items get the first pass's short budget. Deferred ones get the
      // medium budget once no open item is left or the first pass stopped
      // paying off, and the full budget once nothing else is left.
      const batch = new Set<FrontierItem>();
      let mode: SolveMode = "quick";
      const stalled = tried - progressAt >= Math.max(5, Math.floor(plateauRuns / 5));
      const fill = (status: SideStatus, rung?: Rung) => {
        for (let k = batch.size; k < room; k++) {
          const it = this.#pick(strategy, o.skipCovered, batch, status, rung, stalled);
          if (!it) break;
          batch.add(it);
        }
      };
      if (!(hardPass && stalled)) fill("open");
      if (!batch.size && hardPass) {
        mode = this.opts.mediumTimeoutMs ? "medium" : "full";
        fill("deferred", 1);
      }
      if (!batch.size && stalled) fill("open");
      if (!batch.size && hardPass) {
        mode = "full";
        fill("deferred", 2);
      }
      if (!batch.size) {
        // looking for a plateau, the pending seeds' sides matter only if one
        // of them is uncovered
        const expand = o.stopWhen !== "plateau" || this.#pendingUncovered();
        if (this.#pendingSeeds.length && expand && this.#expandSeeds()) continue;
        const fr = this.focusReport();
        if (fr && fr.fullyCovered < fr.branches && (await this.#relax())) continue;
        if (mutating && !started) start();
        if (started && !spent() && (await round())) continue;
        if (this.#pendingSeeds.length) stopped = "plateau";
        break;
      }
      const items = [...batch];
      // items solved on a larger budget than the first pass's (retried
      // deferred ones, and open ones once the search has stalled)
      const retried = mode === "quick" ? [] : items;
      tried += items.length;
      // an optimistic run is a plain run: it is not judged against the item
      const forItem = (it: FrontierItem, p: Plan) => (p.optimistic ? undefined : it);
      if (items.length === 1) {
        const item = items[0]!;
        const plan = await this.#plan(item, this.#solver, mode);
        if (plan) this.#judgeOptimistic(item, plan, await this.runInput(plan.input, forItem(item, plan), plan.resume));
      } else {
        const plans = await Promise.all(items.map((it, k) => this.#plan(it, this.#solverFor(k), mode)));
        const results = await Promise.all(items.map((it, k) => (plans[k] ? this.#execute(plans[k].input, forItem(it, plans[k])) : undefined)));
        items.forEach((it, k) => {
          if (plans[k] && results[k]) this.#judgeOptimistic(it, plans[k], this.#record(plans[k].input, results[k], forItem(it, plans[k])));
        });
      }
      for (const item of retried) {
        if (item.status === "seen") hardFails = 0;
        else if (item.status === "deferred" || item.status === "unknown") hardFails++;
      }
      if (hardPass && hardFails >= patience) {
        hardPass = false;
        this.hardPassStopped++;
      }
      for (const item of items) {
        // a deferred item has not failed yet
        if (item.status === "seen" || item.status === "deferred") continue;
        const k = `${item.site}|${item.dir}`;
        this.sideAttempts.set(k, (this.sideAttempts.get(k) ?? 0) + 1);
      }
      if (started && (ending || tried - roundAt >= every) && this.runs.length - runs0 < maxRuns) {
        // nothing left to mutate: the solver's plateau stands
        if (!(await round()) && ending) {
          stopped = "plateau";
          break;
        }
      }
    }

    await this.#judgeRejections();
    const fresh = [...this.findingsByKey.values()].filter(
      (f) => f.firstRun >= runs0 && !known.has(f.key) && f.triage !== "expected" && f.triage !== "ignored",
    );
    if (this.opts.replayOnV8) for (const f of fresh) if (!f.v8) await this.replayFinding(f.id);
    metrics.exploreSeconds.observe({ target: this.target }, (performance.now() - t0) / 1000);
    this.#cache.flush();
    if (this.opts.metricsFile) await writeMetricsFile(this.opts.metricsFile);
    return {
      runs: this.runs.length - runs0,
      totalRuns: this.runs.length,
      solverCalls: this.solverCalls - solver0,
      elapsedMs: performance.now() - t0,
      runMs: this.runMs - runMs0,
      ...(this.opts.resume !== false ? { resume: { ...this.resumeStats } } : {}),
      stopped,
      newFindings: fresh.filter((f) => f.v8?.verdict !== "divergent"),
      engineDivergent: fresh.filter((f) => f.v8?.verdict === "divergent"),
      solver: statsDelta(this.solverStats, stats0),
      coverage: this.coverageSummary(),
      ...(mutating
        ? {
            mutation: {
              run: this.mutationStats.run - mutation0.run,
              kept: this.mutationStats.kept - mutation0.kept,
              edges: this.#edges.size,
            },
          }
        : {}),
      frontier: this.frontierSummary(),
      focus: this.focusReport(),
      ...(this.#seeded ? { seeds: this.seedReport() } : {}),
    };
  }

  /** Solves and runs one chosen frontier item. */
  async exploreItem(id: number): Promise<{ item: FrontierItem; run?: RunRecord }> {
    const item = this.items[id];
    if (!item) throw new Error(`no frontier item ${id}`);
    if (item.status !== "open" && item.status !== "deferred") return { item };
    const plan = await this.#plan(item);
    if (!plan) return { item };
    const run = await this.runInput(plan.input, plan.optimistic ? undefined : item, plan.resume);
    this.#judgeOptimistic(item, plan, run);
    await this.#judgeRejections();
    return { item, run };
  }

  // ---- V8 replay -------------------------------------------------------------

  /** Replays a finding's input on Node (V8) and records the verdict. */
  async replayFinding(id: number): Promise<V8Check> {
    const f = this.findings().find((x) => x.id === id);
    if (!f) throw new Error(`no finding ${id}`);
    if (this.opts.against) return this.#replayVersions(f);
    this.#replayBundle ??= bundleReplay(this.schema, { outDir: this.opts.outDir, interleave: this.opts.interleave });
    let o: ReplayOutcome;
    try {
      o = await replayOnNode(await this.#replayBundle, f.input, this.opts.replayTimeoutMs);
    } catch (e) {
      this.#replayBundle = undefined;
      o = { status: "error", detail: (e as Error).message, ms: 0 };
    }
    f.v8 = { verdict: verdictFor(f, o), status: o.status, name: o.error?.name, message: o.error?.message, detail: o.detail, ms: o.ms };
    metrics.v8Replays.inc({ target: this.target, verdict: f.v8.verdict });
    await this.#saveLedger();
    return f.v8;
  }

  /**
   * A difference between versions is confirmed when the two replay differently
   * on Node, each version in a process of its own: not sharing a dependency's
   * state, as in the engine, and without the engine's own quirks.
   */
  async #replayVersions(f: Finding): Promise<V8Check> {
    const a = this.opts.against!;
    this.#replayBundle ??= bundleReplay(this.schema, { outDir: this.opts.outDir, interleave: this.opts.interleave });
    this.#replayBaseBundle ??= bundleReplay({ ...this.schema, file: a.baseFile }, { outDir: this.opts.outDir, interleave: this.opts.interleave, base: a });
    const t0 = performance.now();
    let verdict: V8Verdict;
    let detail: string | undefined;
    let change: V8Check["change"];
    let status: V8Check["status"] = "error";
    let message: string | undefined;
    try {
      const [h, b] = await Promise.all([
        replayOnNode(await this.#replayBundle, f.input, this.opts.replayTimeoutMs),
        replayOnNode(await this.#replayBaseBundle, f.input, this.opts.replayTimeoutMs),
      ]);
      status = h.status;
      change = { head: briefOutcome(h), base: briefOutcome(b) };
      const failed = [h, b].find((x) => x.status === "error");
      // a timeout or a crash is not the change's doing alone
      const unplaced = [h, b].some((x) => x.status === "timeout" || x.status === "hang" || x.status === "crash");
      if (failed) [verdict, detail] = ["error", failed.detail];
      else if (unplaced) verdict = "divergent";
      else {
        message = outcomeDifference(h, b);
        verdict = message === undefined ? "divergent" : "confirmed";
      }
    } catch (e) {
      this.#replayBundle = undefined;
      this.#replayBaseBundle = undefined;
      [verdict, detail] = ["error", (e as Error).message];
    }
    f.v8 = { verdict, status, name: "BehaviorChange", message, detail, change, ms: performance.now() - t0 };
    metrics.v8Replays.inc({ target: this.target, verdict });
    return f.v8;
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
    f.expectedBy = undefined;
    this.#expectedBySeeds.delete(f.key);
    await this.#saveLedger();
    return f;
  }

  ledgerPath(): string {
    const rel = path.relative(process.cwd(), this.opts.file).replace(/[\\/]/g, "__");
    return path.join(this.opts.ledgerDir, `${rel}#${this.opts.exportName}.json`);
  }

  #loadLedger(): void {
    if (this.opts.against) return;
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
          ...(e.unhandled ? { unhandled: true } : {}),
          input: e.input,
          args: e.input.args,
          firstRun: -1,
          count: 0,
          triage: e.triage,
          note: e.note,
          v8: e.v8,
          envKeys: e.envKeys,
        });
      }
    } catch {
      // a corrupt ledger is ignored; it is rewritten on the next change
    }
  }

  async #saveLedger(): Promise<void> {
    if (this.opts.against) return;
    const findings: LedgerEntry[] = this.findings().map((f) => ({
      key: f.key,
      triage: f.expectedBy ? "new" : f.triage,
      note: f.expectedBy ? undefined : f.note,
      kind: f.kind,
      name: f.name,
      message: f.message,
      location: f.location,
      ...(f.unhandled ? { unhandled: true } : {}),
      input: f.input,
      v8: f.v8,
      envKeys: f.envKeys,
    }));
    await mkdir(this.opts.ledgerDir, { recursive: true });
    const target = { file: this.opts.file, exportName: this.opts.exportName };
    await writeFile(this.ledgerPath(), JSON.stringify({ target, findings }, null, 2) + "\n");
  }

  // ---- reporting -----------------------------------------------------------

  coverageSummary(): ExploreReport["coverage"] {
    let covered = 0;
    let sites = 0;
    let mCovered = 0;
    let mSites = 0;
    for (const s of this.sites.values()) {
      const sides = Number(s.covered[0]) + Number(s.covered[1]);
      if (isModelSite(s.site)) {
        mCovered += sides;
        mSites++;
      } else {
        covered += sides;
        sites++;
      }
    }
    return {
      sites,
      sidesCovered: covered,
      sidesTotal: sites * 2,
      ...(mSites ? { models: { sites: mSites, sidesCovered: mCovered, sidesTotal: mSites * 2 } } : {}),
    };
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

  /**
   * Solver time charged to each branch side (site and direction) over its
   * frontier items, with whether any run has taken the side. Sides with no
   * solver time are left out.
   */
  sideCosts(): SideCost[] {
    const by = new Map<string, SideCost>();
    for (const it of this.items) {
      const c = this.itemCosts.get(it.id);
      if (!c) continue;
      const key = `${it.site}|${it.dir}`;
      let e = by.get(key);
      if (!e) {
        const s = this.sites.get(it.site);
        e = { site: it.site, dir: it.dir, source: s?.source, covered: !!s?.covered[it.dir ? 1 : 0], items: 0, ms: 0, calls: 0, noMs: 0, statuses: {} };
        by.set(key, e);
      }
      e.items++;
      e.ms += c.ms;
      e.calls += c.calls;
      e.noMs += c.noMs;
      e.statuses[it.status] = (e.statuses[it.status] ?? 0) + 1;
    }
    return [...by.values()].sort((a, b) => b.ms - a.ms);
  }

  /** solver ms charged to sides some run has taken, and to sides none has */
  solverMsByFate(): { covered: number; uncovered: number } {
    const out = { covered: 0, uncovered: 0 };
    for (const c of this.sideCosts()) out[c.covered ? "covered" : "uncovered"] += c.ms;
    return out;
  }

  frontierSummary(): Record<SideStatus, number> {
    const out: Record<SideStatus, number> = { seen: 0, open: 0, deferred: 0, infeasible: 0, unknown: 0, diverged: 0, unsupported: 0 };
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
        want: base.sym && node !== undefined ? prettyBranch(base.sym, node, it.dir, this.schema, envKeysOf(base)) : "?",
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
        condition: prettyBranch(r.sym!, r.sym!.trace[i]![3], taken, this.schema, envKeysOf(r)),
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
   * `npx vitest run --root .concolic/tests`).
   */
  async exportTest(findingId: number, outFile?: string): Promise<{ path: string; code: string }> {
    const f = this.findings().find((x) => x.id === findingId);
    if (!f) throw new Error(`no finding ${findingId}`);
    const out = path.resolve(
      outFile ?? path.join(process.cwd(), ".concolic", "tests", `${this.opts.exportName}.finding${f.id}.test.ts`),
    );
    // from where the file really is: the test runner resolves imports from the real path
    // (os.tmpdir() is a link on macOS)
    await mkdir(path.dirname(out), { recursive: true });
    const here = realpathSync(path.dirname(out));
    const rel = (p: string) => {
      const r = path.relative(here, p).replace(/\\/g, "/");
      return r.startsWith(".") ? r : `./${r}`;
    };
    const lines = [
      `// Generated by concolic from finding #${f.id} (${f.kind}${f.name ? `: ${f.name}` : ""}).`,
      `// Replays the input that triggered it; fails until the bug is fixed.`,
      `import { it, vi } from "vitest";`,
    ];
    const run = f.firstRun >= 0 ? this.runs[f.firstRun] : undefined;
    const used = (prefix: string) => !!run?.sym?.vars.some((v) => v.name.startsWith(prefix));
    const shim = (name: string) => rel(fileURLToPath(new URL(`../../frontend/shims/${name}`, import.meta.url)));
    if (used("mock.fs_read#") || used("mock.fs_exists#")) {
      // the engine's fs shim, fed with the recorded reads
      const data = { fs_read: f.input.mocks.fs_read ?? [], fs_exists: f.input.mocks.fs_exists ?? [] };
      lines.push(
        `vi.hoisted(() => {`,
        `  const inputs: Record<string, unknown[]> = ${jsLiteral(data)};`,
        `  const calls: Record<string, number> = {};`,
        `  (globalThis as any).__ccMock = (name: string) => inputs[name]?.[(calls[name] = (calls[name] ?? 0) + 1) - 1];`,
        `});`,
      );
      for (const [spec, file] of [["node:fs", "fs.cjs"], ["fs", "fs.cjs"], ["node:fs/promises", "fs-promises.cjs"], ["fs/promises", "fs-promises.cjs"]]) {
        lines.push(`vi.mock(${JSON.stringify(spec)}, async () => { const m = (await import(${JSON.stringify(shim(file!))})).default; return { ...m, default: m }; });`);
      }
    }
    // A run that chose which waiting call or timer goes first (mock.$order#c)
    // is replayed by settling the calls by hand, in that order.
    const order = (f.input.mocks["$order"] ?? []).map(Number);
    const scheduled = order.length > 0 && (this.schema.mocks ?? []).some((m) => (!m.builtin || m.builtin === "callback") && m.async);
    if (scheduled) {
      lines.push(
        `const deferred = vi.hoisted(() => {`,
        `  const pending: Array<() => void> = [];`,
        `  // call k of a mocked async function: answered (or failed) when the test settles it`,
        `  const stub = (name: string, values: unknown[], fails: unknown[]) => {`,
        `    let k = 0;`,
        `    return () => {`,
        `      const i = k++;`,
        `      const error = fails[i] === true ? Object.assign(new Error(\`concolic: \${name}() failed\`), { name: "MockFailure" }) : undefined;`,
        `      return new Promise((resolve, reject) => void pending.push(() => (error ? reject(error) : resolve(values[i]))));`,
        `    };`,
        `  };`,
        `  return { pending, stub };`,
        `});`,
      );
    }
    for (const m of this.schema.mocks ?? []) {
      if (m.builtin && m.builtin !== "callback") continue;
      // a callback is an argument of the call, not an import: a const the call takes
      const callback = m.builtin === "callback";
      const calls = f.input.mocks[m.exportName] ?? [];
      // calls the input made to fail (see failsMock) reject or throw the error the engine's stub makes
      const fails = f.input.mocks[failsName(m.exportName)] ?? [];
      if (scheduled && m.async) {
        const stub = `deferred.stub(${JSON.stringify(m.exportName)}, [${calls.map(jsLiteral).join(", ")}], ${JSON.stringify(fails)})`;
        lines.push(
          ...(callback
            ? [`const ${m.exportName} = ${stub};`]
            : [
                `vi.mock(${JSON.stringify(rel(m.module))}, async (importOriginal) => ({`,
                `  ...(await importOriginal<object>()),`,
                `  ${m.exportName}: ${stub},`,
                `}));`,
              ]),
        );
        continue;
      }
      const failure = `Object.assign(new Error(${JSON.stringify(`concolic: ${m.exportName}() failed`)}), { name: "MockFailure" })`;
      const chain = Array.from({ length: Math.max(calls.length, fails.length) }, (_, k) =>
        fails[k] === true
          ? m.async ? `.mockRejectedValueOnce(${failure})` : `.mockImplementationOnce(() => { throw ${failure}; })`
          : `.${m.async ? "mockResolvedValueOnce" : "mockReturnValueOnce"}(${jsLiteral(calls[k])})`,
      ).join("");
      lines.push(
        ...(callback
          ? [`const ${m.exportName} = vi.fn()${chain};`]
          : [
              `vi.mock(${JSON.stringify(rel(m.module))}, async (importOriginal) => ({`,
              `  ...(await importOriginal<object>()),`,
              `  ${m.exportName}: vi.fn()${chain},`,
              `}));`,
            ]),
      );
    }
    const title = `${f.name ?? f.kind}: ${f.message ?? ""}`.trim();
    const env = (f.envKeys ?? []).map((key, k) => {
      const v = f.input.mocks.env?.[k];
      return typeof v === "string" ? `  process.env[${JSON.stringify(key)}] = ${JSON.stringify(v)};` : `  delete process.env[${JSON.stringify(key)}];`;
    });
    const call = `${this.opts.exportName}(${callArgs(this.schema, f.input.args).map((a, i) => argLiteral(this.schema, i, a, (pf) => f.input.mocks[failsName(pf)]?.[0] === true)).join(", ")})`;
    const body = scheduled
      ? [
          // the engine's scheduler (host/prelude.js): what waits is the pending calls in
          // call order, then the next timer; with several, the recorded choice says which
          `  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });`,
          `  vi.setSystemTime(new Date(Date.UTC(2026, 0, 1)));`,
          `  const order: number[] = ${JSON.stringify(order)};`,
          `  let choice = 0;`,
          `  const result = Promise.resolve(${call});`,
          `  result.catch(() => {}); // seen below`,
          `  for (let step = 0; step < 1000; step++) {`,
          `    await new Promise((r) => setImmediate(r));`,
          `    const n = deferred.pending.length + (vi.getTimerCount() > 0 ? 1 : 0);`,
          `    if (n === 0) break;`,
          `    let pick = 0;`,
          `    if (n > 1 && choice < ${MAX_SCHEDULE_CHOICES}) {`,
          `      const v = order[choice++] ?? 0;`,
          `      pick = Number.isInteger(v) && v >= 0 && v < n - 1 ? v : n - 1;`,
          `    }`,
          `    if (pick < deferred.pending.length) deferred.pending.splice(pick, 1)[0]!();`,
          `    else await vi.advanceTimersToNextTimerAsync();`,
          `  }`,
          `  await result;`,
        ]
      : [`  await ${call};`];
    lines.push(
      `import { ${this.opts.exportName} } from ${JSON.stringify(rel(this.opts.file))};`,
      ``,
      `it(${JSON.stringify(`finding #${f.id} ${title}`)}, async () => {`,
      ...env,
      ...(f.unhandled
        ? [
            // the call returns normally: the failure is a rejection nobody handles
            `  const unhandled: unknown[] = [];`,
            `  const onRejection = (e: unknown) => void unhandled.push(e);`,
            `  process.on("unhandledRejection", onRejection);`,
            `  try {`,
            ...body.map((l) => `  ${l}`),
            `    for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r));`,
            `  } finally {`,
            `    process.off("unhandledRejection", onRejection);`,
            `  }`,
            `  if (unhandled.length) throw unhandled[0];`,
          ]
        : body),
      `}${f.kind === "timeout" ? `, ${this.opts.runTimeoutMs * 5}` : ""});`,
      ``,
    );
    const code = lines.join("\n");
    await mkdir(path.dirname(out), { recursive: true });
    await writeFile(out, code);
    return { path: out, code };
  }
}

const hasWrap = (n: SchemaNode): boolean =>
  !!n.wrap ||
  n.kind === "callback" ||
  (n.kind === "object" && n.fields.some((f) => hasWrap(f.node))) ||
  (n.kind === "array" && hasWrap(n.element)) ||
  (n.kind === "tuple" && n.elements.some(hasWrap)) ||
  (n.kind === "optional" && hasWrap(n.inner));

/** JS source for a value of `node`: a promise or async iterable parameter is built as one */
export function jsLiteralFor(node: SchemaNode, v: unknown, rejects: (pf: string) => boolean = () => false): string {
  if (!hasWrap(node)) return jsLiteral(v);
  const { wrap: _, ...bare } = node;
  const plain = (): string => {
    switch (bare.kind) {
      case "object":
        if (!isPlainObjectValue(v)) return jsLiteral(v);
        return `{ ${Object.entries(v)
          .map(([k, x]) => {
            const f = bare.fields.find((g) => g.name === k);
            return `${/^[A-Za-z_$][\w$]*$/.test(k) ? k : JSON.stringify(k)}: ${f ? jsLiteralFor(f.node, x) : jsLiteral(x)}`;
          })
          .join(", ")} }`;
      case "array":
        return Array.isArray(v) ? `[${v.map((e) => jsLiteralFor(bare.element, e)).join(", ")}]` : jsLiteral(v);
      case "tuple":
        return Array.isArray(v) ? `[${v.map((e, i) => (bare.elements[i] ? jsLiteralFor(bare.elements[i]!, e) : jsLiteral(e))).join(", ")}]` : jsLiteral(v);
      case "optional":
        return v === undefined || isUndefinedMarker(v) || v === null ? jsLiteral(v) : jsLiteralFor(bare.inner, v);
      case "callback":
        // calls answer from the mock of that name, declared above the test
        return bare.returns ? bare.name : bare.async ? "async () => undefined" : "() => undefined";
      default:
        return jsLiteral(v);
    }
  };
  const body = plain();
  if (node.wrap === "promise") {
    return node.pf && rejects(node.pf)
      ? `Promise.reject(Object.assign(new Error(${JSON.stringify(`concolic: ${node.pf}() failed`)}), { name: "MockFailure" }))`
      : `Promise.resolve(${body})`;
  }
  if (node.wrap === "asyncIterable") return `(async function* () { yield* ${body}; })()`;
  return body;
}

const isPlainObjectValue = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v) && !isUndefinedMarker(v) && !markerOf(v);

/** the literal of the i-th argument of a call (rest elements take their element's node) */
function argLiteral(schema: TargetSchema, i: number, v: unknown, rejects?: (pf: string) => boolean): string {
  const p = schema.params[Math.min(i, schema.params.length - 1)];
  if (!p) return jsLiteral(v);
  const node = p.rest && p.node.kind === "array" ? p.node.element : p.node;
  return jsLiteralFor(node, v, rejects);
}

/** the names of the promise parameters in a schema */
function promiseNames(schema: TargetSchema): string[] {
  const out: string[] = [];
  const walk = (n: SchemaNode): void => {
    if (n.pf) out.push(n.pf);
    if (n.kind === "object") n.fields.forEach((f) => walk(f.node));
    else if (n.kind === "array" || n.kind === "set") walk(n.element);
    else if (n.kind === "tuple") n.elements.forEach(walk);
    else if (n.kind === "optional") walk(n.inner);
    else if (n.kind === "alts") n.alts.forEach(walk);
    else if (n.kind === "union") n.variants.forEach((v) => walk(v.node));
  };
  schema.params.forEach((p) => walk(p.node));
  return out;
}

/** the arguments of the call an input stands for (rest elements one by one) */
function callArgs(schema: TargetSchema, args: unknown[]): unknown[] {
  const rest = args[schema.params.length - 1];
  if (!schema.params.at(-1)?.rest) return args;
  return [...args.slice(0, schema.params.length - 1), ...(Array.isArray(rest) ? rest : [])];
}

/** the furthest a Date's time can be from the epoch */
const MAX_TIME = 8.64e15;

/** the keys of each Map (and primitive elements of each Set) differ */
function distinctKeys(vars: readonly VarLike[]): string[] {
  const groups = new Map<string, string[]>();
  for (const v of vars) {
    const at = /^(.*)\$key\[\d+\]$/.exec(v.name);
    // variables of one collection with different sorts are alternatives of one key type
    if (at) groups.set(`${at[1]} ${v.kind}`, [...(groups.get(`${at[1]} ${v.kind}`) ?? []), smtVarName(v.name)]);
  }
  // pair by pair: the bit-vector encoding takes no longer `distinct`
  return [...groups.values()].flatMap((g) => g.flatMap((a, i) => g.slice(i + 1).map((b) => `(distinct ${a} ${b})`)));
}

/** orders two ranks of one length, first difference first */
function lexCompare(a: number[], b: number[]): number {
  for (let i = 0; i < a.length; i++) {
    if (a[i]! < b[i]!) return -1;
    if (a[i]! > b[i]!) return 1;
  }
  return 0;
}

/** JS source for an input value (markers become what they stand for) */
export function jsLiteral(v: unknown): string {
  if (isUndefinedMarker(v) || v === undefined) return "undefined";
  const marker = markerOf(v);
  const held = marker && (v as Record<string, unknown>)[marker];
  if (marker === "$date") return `new Date(${held === null ? "NaN" : held})`;
  if (marker === "$map") return `new Map(${jsLiteral(held)})`;
  if (marker === "$set") return `new Set(${jsLiteral(held)})`;
  if (Array.isArray(v)) return `[${v.map(jsLiteral).join(", ")}]`;
  if (v !== null && typeof v === "object") {
    const fields = Object.entries(v).map(([k, x]) => `${/^[A-Za-z_$][\w$]*$/.test(k) ? k : JSON.stringify(k)}: ${jsLiteral(x)}`);
    return `{ ${fields.join(", ")} }`;
  }
  if (typeof v === "number" && Object.is(v, -0)) return "-0";
  return JSON.stringify(v);
}

/** the code unit of an SMT-LIB character escape such as \u{7e} */
function smtCharCode(escape: string): number {
  return parseInt(escape.slice(3, -1), 16);
}

function numInt(n: number, sort: NumberSort): string {
  if (sort === "Real") return n < 0 ? `(- ${-n}.0)` : `${n}.0`;
  return n < 0 ? `(- ${-n})` : `${n}`;
}

function numBV(n: number): string {
  return n < 0 ? `(bvneg (_ bv${-n} 64))` : `(_ bv${n} 64)`;
}

/** what must match between a resumed run and a re-run of the same input */
function runSignature(r: RunResult): string {
  const trace = (r.sym?.trace ?? []).map((t) => `${t[0]}:${t[1]}:${t[2]}:${t[4]}`).join(" ");
  return JSON.stringify([r.status, r.value ?? null, r.error?.name ?? null, r.error?.message ?? null, trace, r.sym?.shape ?? null]);
}

/** literal for pinning a variable to its run value, or undefined if inexpressible */
function pinLiteral(kind: number, concrete: unknown, sort: NumberSort): string | undefined {
  if (kind !== SymKind.NUM) return literalFor(kind, concrete, sort);
  const n = Number(concrete);
  if (!Number.isFinite(n) || (sort !== "Real" && !Number.isInteger(n))) return undefined;
  try {
    return numLit(n, sort).s;
  } catch {
    return undefined;
  }
}

/** a variable's run value as a model would give it; undefined if not a finite number */
function runValue(kind: number, concrete: unknown): ModelValue | undefined {
  if (kind === SymKind.BOOL) return !!concrete;
  if (kind === SymKind.STR) return String(concrete);
  const n = Number(concrete);
  return Number.isFinite(n) ? n : undefined;
}

function literalFor(kind: number, concrete: unknown, sort: NumberSort): string {
  if (kind === SymKind.BOOL) return concrete ? "true" : "false";
  if (kind === SymKind.STR) return strLit(String(concrete));
  const n = Number(concrete);
  return sort === "BV" ? numBV(n) : numInt(n, sort);
}

function envKeysOf(r: { notes?: Record<string, unknown[]> }): string[] | undefined {
  const keys = r.notes?.env;
  return keys?.every((k) => typeof k === "string") ? (keys as string[]) : undefined;
}

/** a replayed outcome in a few words */
function briefOutcome(o: ReplayOutcome): string {
  const text = o.status === "return" ? JSON.stringify(o.value) ?? "undefined" : o.error ? `${o.status} ${o.error.name}: ${o.error.message ?? ""}` : o.status;
  return text.length > 300 ? `${text.slice(0, 300)}...` : text;
}

function verdictFor(f: Finding, o: ReplayOutcome): V8Verdict {
  if (o.status === "error") return "error";
  if (o.status !== f.kind) return "divergent";
  if (f.kind !== "throw") return "confirmed";
  if (!!o.unhandled !== !!f.unhandled) return "divergent";
  if (o.error?.name !== f.name) return "divergent";
  return o.error?.message === f.message ? "confirmed" : "message-differs";
}
