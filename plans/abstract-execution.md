# Abstract execution in concolic

Should abstract execution be added to this project? Where would it fit, what
would it speed up, and what could it replace? This plan covers what the term
means, what the code already does, what other projects have built, and the
order in which to try it.

## Summary

- Everything abstract in the project today works **on one recorded path**.
  `absint.ts`, `refine.ts` and `relate.ts` evaluate the *terms of a trace*.
  Nothing reasons about code that no run has executed, and that unexecuted
  code holds every frontier item's target. Abstract execution would fill that
  gap.
- **Recommendation:** build one target-local abstract executor over the
  bundled JavaScript. It would reuse the `absint.ts` domains and report two
  facts:
  1. **Branch sides that cannot be reached** (proofs). These would close
     frontier items without calling a solver, and would come out of the
     coverage total.
  2. **Necessary conditions on the inputs** for reaching a branch side or a
     focus region. These would be added as refinements to queries and would
     prune items in directed mode and in CI.
- After that, in order of expected payoff:
  - loop iteration bounds that a side needs, which would replace the
    `loopFree` attempt;
  - "abstract placeholders" for unmodeled calls, which would replace some
    concretizations and pins;
  - abstract subsumption of frontier items, an experiment.
- **It cannot replace the solver, the engine or mutation.** An
  over-approximation proves that something is impossible. It does not
  produce inputs. The engine stays the ground truth.
- **Prior work.** I found no published work or repository that combines
  abstract execution with concolic testing of JavaScript or TypeScript. Each
  piece has precedent in C and Java tools:
  - Crabs (VMCAI'16)
  - BEACON (S&P'22)
  - ColorGo (arXiv 2025)
  - PathCrawler (AST'21)
  - SMASH (POPL'10)
  - TracerX (arXiv 2020)
  - SWEET (RTSS'06)

  The sources are listed at the end.
- **Do Phase 0 (measurement) before building anything.** It gives an upper
  bound on the win: the share of solver time spent on sides that are never
  covered.

## 1. What "abstract execution" means

The term covers four related ideas. Each one maps onto a different part of
this project.

| Sense | Origin | Idea | Where it maps here |
| --- | --- | --- | --- |
| **A. Schematic programs** | Steinhöfel & Hähnle, KeY ([iFM'19](https://www.key-project.org/material/AbstractExecution/AbstractExecution.pdf), [thesis](https://tuprints.ulb.tu-darmstadt.de/8540), [JAR'24](https://link.springer.com/article/10.1007/s10817-023-09692-0)) | Symbolic execution of programs with *placeholders* for unknown statements or expressions. A placeholder has a frame (what it may read or write) and abrupt-completion branches. Used to prove transformation rules correct. | Unknown code inside a run: unmodeled natives, mocks, lost shadows (§4.5). |
| **B. Abstract interpretation run as an interpreter** | Gustafsson, Ermedahl et al., SWEET ([RTSS'06](https://www.es.mdu.se/publications/995-Automatic_Derivation_of_Loop_Bounds_and_Infeasible_Paths_for_WCET_Analysis_using_Abstract_Execution)) | Execute the program on abstract values. Split the state at undecided branches, merge it at join points, and iterate loops without widening (or with bounded widening). This yields loop bounds and infeasible paths. Termination is not guaranteed, so slicing and limits are needed. | Proving sides unreachable, necessary conditions, loop bounds (§4.1–4.4). |
| **C. Abstraction inside symbolic execution** | Anand, Păsăreanu & Visser ([SPIN'06](https://cs.stanford.edu/people/saswat/research/spin06.pdf)); TracerX ([arXiv 2012.00556](https://arxiv.org/abs/2012.00556)); Kuznetsov et al. state merging ([PLDI'12](https://www.plai.ifi.lmu.de/publications/pldi12-statemerging.pdf)); Prepack's fork/join over abstract values | Subsumption: skip a state whose abstraction (or interpolant) is covered by a state already explored. Merging: join states at control-flow join points. | Frontier pruning and the reuse of unsat cores (§4.6). |
| **D. Static abstraction steering dynamic search** | Crabs ([arXiv 1511.02615](https://arxiv.org/abs/1511.02615)), BEACON ([S&P'22](https://www.cse.ust.hk/~charlesz/papers/beacon.pdf)), ColorGo ([arXiv 2505.21130](https://arxiv.org/abs/2505.21130)), PathCrawler ([arXiv 2105.05517](https://arxiv.org/abs/2105.05517)), SMASH ([POPL'10](https://microsoft.com/en-us/research/wp-content/uploads/2016/02/smash.pdf)), Jelly's approximate interpretation ([PLDI'24](https://cs.au.dk/~amoeller/papers/approx)) | A static over-approximation proves goals unreachable, gives necessary preconditions or ranks the search. The dynamic side supplies the "must" facts (real runs). | The overall architecture: concolic search is the must side, abstract execution the may side. |

The plan uses **B** as the engine, applied in the manner of **D**. It borrows
the placeholder idea from **A** for unknown code, and keeps **C** as a later
experiment.

## 2. What already exists, and the gap

| Already here | What it does | Kind |
| --- | --- | --- |
| `absint.ts` `AbsEval` / `Narrow` | Evaluate a SymNode term over intervals with congruences and over string-part domains, forwards and backwards | Abstract interpretation of **path terms** |
| `refine.ts` (+ `relate.ts`) | Per-variable refinements, then "?" atoms; contradictions, witnesses, dropping entailed atoms, `refineHints` | Abstract pre-solving of **one query** |
| Unsat cores + core lifting, `qcache.ts` | A query that contains a known core is unsat; cores are lifted to hold for every length | Interpolant-like reuse, **syntactic** |
| `loops.ts` / `loopFree` | Drop loop conditions from a query (off; did not pay) | Path-level loop abstraction |
| `branches.ts` | Static branch list and the line ranges each side guards | Syntax only |
| `callgraph.ts` | Name-based call distance for the directed strategy | Syntax only, over-approximate |
| Run shapes, mutation | Guidance where symbolic data is lost | Dynamic heuristics |

**The gap.** Every semantic fact comes from a trace. Several things follow
from that:

- A side that no run reaches stays `open`, `deferred` or `unknown` until the
  budgets run out. The README notes that unsat and unknown queries take most
  of the solver time, and the full-budget hard pass goes mostly to them.
- Coverage cannot tell "unreachable" apart from "not found yet". PathCrawler
  argues that this distinction is the point of exhaustive branch coverage.
- The directed strategy ranks by name-based call distance and by line
  distance. Nothing tells it that inputs which fail `x > 10` at entry can
  never reach the focus.
- `#gain` counts uncovered static branches inside the line range a side
  guards. It sees nothing across calls, and nothing about which of those
  branches are feasible from the side.

Abstract execution answers questions about code that no run has executed.
The project's current machinery cannot answer those questions.

## 3. Design: one abstract executor, several consumers

### 3.1 What it executes

**Run it over the bundled JavaScript that the engine runs, not over the
TypeScript source.** The reasons:

- The bundle is the exact program: esbuild lowering, mocks, shims, the
  harness, and `node_modules` code as bundled.
- Engine sites are bundle `line:col:pc` mapped through the same source map
  (`Session#siteKey`). The AE's branch positions go through
  `toSource(line, col)` and land on the same keys. When a mapping is
  ambiguous, for example several pcs at one position or a position that maps
  to nothing, the executor gives no verdict.
- No TypeScript-only constructs need handling. Parameter *types* come from
  `TargetSchema`, which already exists.

Parse the bundle with the TypeScript parser that core already uses in
`assume.ts`.

**Alternative considered: abstract mode inside QuickJS.** The engine would
carry abstract-value ids in the shadow slot and fork at undecided branches,
the way Prepack does. It has exact semantics for free. The engine cannot join
heaps at merge points, though, so it degenerates into path enumeration and
cannot prove a side unreachable through a loop. Rejected for the first
version. It may return as "abstract probes" from suspended states (§4.6).

### 3.2 Domains and state

- **Primitives.** Reuse `absint.ts` `Num`, `Str` and `bool` as they are:
  interval with congruence and an optional set, strings as parts with
  length, characters and head. Move the domain code (not the SymNode walk)
  into a module both sides can import, or import `absint.ts` from the new
  module in `packages/core/src/`. Core already depends on frontend, so the
  executor belongs in core to avoid a dependency cycle.
- **Kinds.** Add a type-tag set (`undefined | null | number | string |
  boolean | object | function`) to every abstract value. That covers JS
  coercions and the `$present` and `$alt` structure of the input schema.
- **Initial state.**
  - Each input path from `TargetSchema` with its declared refinements
    (`declared.ts`) and active assumptions (`assume.ts` `atoms`).
  - Array lengths in `[required, 6]`, or the widened bound after seeding.
  - Literal unions as finite sets.
  - Mock return values as their declared types.
- **Heap.** Track only objects that come from inputs, one abstract object
  per input path, plus object and array literals allocated in the target, by
  allocation site. Anything else is **top**: property reads on unknown
  objects, values returned by unknown callees, `this` in methods, getters,
  Proxies, `valueOf` and `toString` on non-primitives, `eval`, `with`.
- **Calls.** Inline functions that are resolved syntactically (direct name in
  the bundle), up to depth *k* (start with 3), with a per-function
  summary cache keyed by the abstract arguments. Recursion and unresolved
  callees return top and havoc everything the callee could reach. Natives
  modeled by the engine (the README's list) get abstract transfer functions,
  most of which `AbsEval` already has as SymOps.
- **Control flow.**
  - Forward over the AST with SWEET-style state splitting and joining at
    statement-level join points.
  - Loops are iterated up to *n* times (start at 8), then widened to the
    domains' tops.
  - `try`/`catch`/`finally` and `throw` use abrupt-completion branches, as
    Steinhöfel's logic does.
  - `await` and `async` functions are treated as top at each suspension point
    in the first version.
- **Budget.** A step limit and a state-count limit, per target and per
  query. Running out yields "no verdict", never "unreachable".

### 3.3 Outputs

```ts
interface AbsExecResult {
  /** sides proved unreachable from the entry under the initial state */
  dead: Set<string>;               // "file:line:col|dir"
  /** for each side reached: necessary facts on input variables at entry */
  needs: Map<string, Atom[]>;      // refine.ts Atom: num/len/bool/str
  /** loop: iteration count range from the entry, where known */
  loopBounds: Map<string, [number, number]>;
  /** sides reachable from each side (forward closure), for ranking */
  reach: Map<string, Set<string>>;
  stats: { steps: number; states: number; gaveUp: string[] };
}
```

`needs` is computed backwards. From the side's condition, walk back to the
entry along the AE's control-flow graph, joining over the paths and applying
`Narrow`-style backward transfer to the input paths. Every fact is
*necessary*: an input that violates it cannot take that side. Facts are
expressed as `refine.ts` `Atom`s, so they plug into `#refineVars` like
declared refinements.

### 3.4 Soundness rule and self-check

The project's existing rule extends to this module. **A static verdict only
removes possibilities that no real run has**: an unreachable side is never
taken, and a necessary fact holds for every input that takes the side.
Anything not modeled is top. Two checks enforce this:

- **Online check.** In `#noteSite`, if a run takes a side marked unreachable,
  or a run that took a side violates a `needs` fact, count
  `concolic_absexec_unsound_total`, log the site, and drop all verdicts for
  that function. In tests (`CONCOLIC_ABSEXEC_STRICT=1`), throw.
- **Corpus check.** In CI and the benchmarks, replay the stored corpora and
  every seed against the verdicts. Never-unsound on
  `examples/`, `examples/real/cookie` and `examples/real/jsonc-parser` is a
  gate for turning the module on by default.

## 4. Where it fits: consumers in order of payoff

### 4.1 Unreachable sides close items without a solver (speed-up and coverage)

- In `#addToTree`, an item whose side is in `dead` is created with status
  `infeasible` and reason `static`. Add a `reason` field to `FrontierItem`.
  `#pick` never sees it. No query, tiers, core lifting, deferral or hard
  pass is spent on it.
- `coverage()` and `coverageSummary()` report `provedUnreachable` next to
  covered and uncovered. The CI summary and `ExploreReport` show
  "uncovered: n (m proved unreachable)". The MCP tools `coverage` and
  `frontier` list the reason.
- `#gain` stops counting branches inside guarded ranges that are unreachable.
- **Expected payoff:** time saved on infeasible, unknown and long-deferred
  items whose side is truly unreachable. Phase 0 measures the ceiling.
- **Replaces:** for those sides, the deferred/hard-pass treatment and the
  optimistic attempt ("branch alone unsat ⇒ infeasible" stays as the
  fallback).

### 4.2 Necessary conditions for the focus (directed mode and CI)

- When a focus is set, or in CI for each changed region, take the join of
  `needs` over the focus region's uncovered sides. That yields a condition
  that every input reaching any of them satisfies. This is BEACON's
  precondition pruning (82.94% of paths pruned there) at the level of input
  variables.
- **Use 1, refinements.** Add the facts to the refinements of *directed
  queries only*, in `#refineVars`, as `declared.ts` facts are added. They
  narrow tiers through `refineHints` and refute queries in step 1 of the
  refinement loop. They are sound because they are necessary.
  Caveat: an item whose goal is a side *on the way* to the focus, not the
  focus itself, must not get the focus's facts. Use the side's own `needs`.
- **Use 2, pruning.** An open item whose prefix already contradicts the focus
  condition cannot lead to the focus. In directed mode it ranks last, and it
  is not deleted, because it can still add coverage. Check this with
  `AbsEval` over the prefix's atoms, which is cheap and needs no solver.
- **Use 3, distance.** Replace `#focusCallDistance` (name-based) with the
  forward `reach` relation: a side ranks by whether the focus is in its reach
  set, then by the number of AE steps.
- **Replaces:** `callgraph.ts` name matching in the directed strategy (keep
  it as the fallback when the AE gives up), and the line-distance heuristic.

### 4.3 Ranking by what a side opens up

- Replace `#gain`'s "uncovered static branches in the guarded line range"
  with "uncovered, reachable sides in `reach(side)`". This crosses calls and
  ignores unreachable code.
- Later, intersect with the item's prefix state: an abstract continuation
  from the flip point, using `AbsEval` facts from the prefix as the initial
  state.
- **Replaces:** the guarded-range counting in `#gain`. Keep `guards` for
  display.

### 4.4 Loop bounds a side needs (replaces `loopFree`)

The README says the following about the loop work so far:

- `loopFree` costs time and loses sides.
- Integer invariants in place of loop terms were tried and removed: none of
  29 queries reached its side.

So do not propose invariants again. Propose **bounds that reaching a side
requires**: the needed iteration count range of each loop on the way, from
SWEET-style abstract iteration (`loopBounds` and `needs` on lengths). Two uses:

- Raise the array bound past 6 (or move the string tier past tiny or small)
  only when a side needs `items.length >= 7`, and do it *before* the first
  query fails, the way a seed's values widen the tier bounds today
  (`#bounds`, `SEED_STR_LEN`).
- Skip a tier the side rules out. `refineHints` already does this from the
  path. This would do it for sides no path has reached yet.

References: Godefroid & Luchaup, partial loop summarization (ISSTA'11);
Saxena et al., loop-extended SE (ISSTA'09).

**Replaces:** `loops.ts`/`loopFree` (off by default today) if Phase 3 beats
it. Otherwise remove both.

### 4.5 Abstract placeholders for unknown code (sense A)

- Today an unmodeled native with symbolic arguments returns a concrete value
  and emits `unmodeled-call`, and the shadow is lost. Values without a shadow
  become *pins* on resume (whole strings for `s["1"]` and similar).
- **The placeholder approach.** Treat such a call as Steinhöfel's abstract
  expression: a fresh variable `call#k` with a **contract**. The contract is
  its kind plus abstract facts relating it to its arguments, taken from a
  small table. Examples:
  - `s.split(sep).length ∈ [1, len(s)+1]`
  - `trim(s)` is a substring of `s`
  - `JSON.stringify(n)` is digits or `null`
  - `Math.round(x) ∈ [x-0.5, x+0.5]`
  - `s.replace(...)` has a length range when the replacement's length is
    known
- **Engine side.** The engine already reports the call. A small extension
  gives the result a shadow `UF(name, args)` for natives in the table.
- **Solver side.** Translate it as a fresh constant constrained by the
  contract's atoms. Models that pick a value the real function cannot
  produce surface as `diverged`, which is the existing status, and
  optimistic solving already copes with that.
- **Expected payoff:** more symbolic branches after string helpers, and fewer
  whole-string pins, so more resumes.
- **Replaces:** some concretizations and pins; the `sym_native_moves` style
  of list gains a sibling, `sym_native_contracts`.
- **Mocks.** Steinhöfel's frames suggest that a mocked function could declare
  what it may change on its arguments (an "assignable" footprint), not just
  return symbolic values. This is a later step and needs a design of its own.

### 4.6 Experiments (only if Phases 1–3 pay)

- **Abstract subsumption with cores** (sense C). A core today is reused when
  its text is contained in the query. TracerX subsumes with interpolants;
  the slides report up to 38× over KLEE (unverified figure). Experiment:
  check semantically, with `AbsEval`, whether an item's prefix state implies
  the prefix part of a lifted core at the same site. If it does, the item is
  infeasible without solving.
- **Jelly call graph.**
  [`@cs-au-dk/jelly`](https://github.com/cs-au-dk/jelly) (npm 0.13.0,
  BSD-3-Clause, maintained, with approximate interpretation) could replace
  `callgraph.ts` for the directed fallback. It runs on Node sources, and the
  V8-replay bundle exists. It needs a dependency and runs as a separate
  process. Measure directed time-to-focus.
- **jsshaker as an oracle.**
  [`jsshaker`](https://github.com/kermanx/jsshaker) (npm 0.3.1, MIT, Rust)
  is a JS tree-shaker built on abstract interpretation. Run it on the bundle
  and treat the branches it removes as *candidates* to cross-check §4.1's
  verdicts. It is not a source of proofs, because an optimizer's soundness
  assumptions differ from ours.
- **Abstract probes in the engine.** From a suspended state at a frontier
  item, run the rest of the program with abstract inputs in the engine
  (Prepack-style forking, bounded) to estimate what the side opens up. Try
  this only if §4.3's static reach is too coarse.
- **CHC for loops.** Z3 is already required, and its CHC solver (Spacer)
  could prove a side unreachable through loops where widening is too coarse.
  This needs the target encoded as Horn clauses, so it is heavy. Consider it
  only if Phase 0 shows many unreachable sides behind loops.

## 5. What it cannot replace (non-goals)

- **The solver.** Abstract execution gives "impossible" and "necessary", not
  inputs. Its facts can feed the `guess` step, but sat answers still come
  from models checked against the full query.
- **The engine and V8 replay.** These stay the ground truth. Every static
  verdict is checked against them (§3.4).
- **Mutation and run shapes.** Parsers branch on token kinds derived from
  input. An abstract executor loses precision there, in the same places the
  concolic shadows are lost. Mutation stays.
- **A general JavaScript abstract interpreter.** TAJS, SAFE and JSAI took
  years and are research or unmaintained. Their heap models are not needed
  here. The scope is target-local and primitive-focused, and the executor
  gives up to top freely. Top is always safe, because only "unreachable" and
  "necessary" verdicts are used.
- **Proving refactorings in CI** (AE's original use in KeY). It is
  Java-only and needs deductive verification. It is out of scope.

## 6. Tooling survey

| Tool | Language / status | Relevance | Use here? |
| --- | --- | --- | --- |
| KeY + Abstract Execution (REFINITY) | Java, verification | Sense A, the source of placeholders and frames | Ideas only |
| SWEET | C/ALF, WCET, academic | Sense B, abstract execution for loop bounds and infeasible paths | Ideas only (algorithm for §3.2, §4.4) |
| [Jelly](https://github.com/cs-au-dk/jelly) | TS, npm `@cs-au-dk/jelly` 0.13.0, maintained | JS/TS call graphs, approximate interpretation | Candidate for §4.6 |
| [TAJS](https://github.com/cs-au-dk/TAJS) | Java, unmaintained (points to Jelly) | JS type and dataflow analysis | No |
| [SAFE](https://github.com/sukyoung/safe) | Scala, KAIST | JS abstract interpretation framework | No (heavy, JVM) |
| JSAI | Scala, research | JS abstract interpreter with configurable domains | Ideas only (reduced product of domains) |
| [jsshaker](https://github.com/kermanx/jsshaker) | Rust, npm 0.3.1, MIT | JS tree-shaking by abstract interpretation | Oracle experiment (§4.6) |
| Prepack | JS, archived | Fork/join over abstract values in a JS interpreter | Ideas only (§3.1 alternative) |
| Apron / ELINA / VPL | C / OCaml | Relational numeric domains (octagons, polyhedra) | Not needed in the first version; octagons only if loops need relations |
| Mopsa, CPAchecker, Crab | C/Python/LLVM | Abstract interpreters and model checkers | No (wrong language) |
| Z3 Spacer (CHC) | Already a dependency | Unreachability with invariants | §4.6 experiment |
| ExpoSE, Sparkplug concolic ([arXiv 2405.06832](https://arxiv.org/abs/2405.06832)) | JS DSE | Peers with no abstraction layer | Comparison only |

## 7. Prior work on the combination

| Work | Combination | Reported result | Lesson for us |
| --- | --- | --- | --- |
| Crabs, Daca, Gupta & Henzinger ([arXiv 1511.02615](https://arxiv.org/abs/1511.02615)) | CEGAR abstraction (CPAchecker) alternating with concolic testing (CREST) | Branch coverage vs CREST 48%→63% best case, 66%→71% average; proves goals unreachable | §4.1: count coverage over sides not proved unreachable |
| BEACON ([S&P'22](https://www.cse.ust.hk/~charlesz/papers/beacon.pdf)) | Static necessary preconditions for reaching the target, checked at run time | 82.94% of paths pruned; 11.5× faster than directed grey-box fuzzers | §4.2 |
| ColorGo ([arXiv 2505.21130](https://arxiv.org/abs/2505.21130)) | Static reachability plus dynamic feasibility for directed concolic execution | — | §4.2/§4.3 ranking |
| PathCrawler, exhaustive branch coverage ([arXiv 2105.05517](https://arxiv.org/abs/2105.05517)) | Concolic testing that aims to *explain* uncovered branches (prove them unreachable) | — | §4.1 reporting |
| SMASH ([POPL'10](https://microsoft.com/en-us/research/wp-content/uploads/2016/02/smash.pdf)) | May summaries (predicate abstraction) with must summaries (dynamic test generation) | — | The overall may/must split |
| Anand, Păsăreanu & Visser ([SPIN'06](https://cs.stanford.edu/people/saswat/research/spin06.pdf), STTT'09) | Abstract subsumption in symbolic execution | — | §4.6 |
| TracerX ([arXiv 2012.00556](https://arxiv.org/abs/2012.00556)) | Interpolation-based subsumption in KLEE | Slides: 38× over KLEE (unverified) | §4.6 (cores as interpolants) |
| Kuznetsov et al. ([PLDI'12](https://www.plai.ifi.lmu.de/publications/pldi12-statemerging.pdf)) | Dynamic state merging in KLEE | — | Merging is a poor fit for a forking concolic engine (§3.1) |
| Godefroid & Luchaup ([ISSTA'11](https://patricegodefroid.github.io/public_psfiles/issta2011.pdf)); Saxena et al. ([ISSTA'09](https://bitblaze.cs.berkeley.edu/lese.html)) | Loop summaries in DSE | — | §4.4 |
| Gustafsson, Ermedahl et al., SWEET ([RTSS'06](https://www.es.mdu.se/publications/995-Automatic_Derivation_of_Loop_Bounds_and_Infeasible_Paths_for_WCET_Analysis_using_Abstract_Execution)) | Abstract execution for loop bounds and infeasible paths | Annotation-free WCET flow facts | §3.2, §4.4 |
| Laursen, Xu & Møller, Jelly ([PLDI'24](https://cs.au.dk/~amoeller/papers/approx)) | Dynamic pre-analysis producing hints for JS static analysis | More call edges and reachable functions on 141 Node.js packages | The reverse direction (dynamic helps static); §4.6 |

**Gap.** I found no prior work that applies abstract execution to concolic
testing of JavaScript or TypeScript, or that pairs it with fork-and-resume
snapshots. GitHub repository search for "abstract execution" and "concolic
abstract interpretation" turned up nothing relevant beyond the tools above.

## 8. Phases

### Phase 0: measure the ceiling (small, do first)

Add three metrics:

- `concolic_items_final_status{status}`
- solver milliseconds per side, accumulated across items
- whether the side was ever covered by the end

Run `scripts/bench-explore.ts` to the plateau and for 60 s on `examples/*`,
`examples/real/cookie` and `examples/real/jsonc-parser`, with and without
`--tests`.

- **Ceiling for §4.1:** solver time on sides that are never covered,
  across every run.
- **Ceiling for §4.2:** in directed runs (`examples/pricing` with a focus,
  and `concolic ci` on a synthetic diff), the share of items that never lead
  to the focus.
- **Go/no-go:** go if either ceiling is at least 15% of the time to plateau.
  Otherwise stop, keep this document, and revisit when targets change.

#### Phase 0 results (2026-12-04)

Built: `Session#sideCosts()` charges each solver check (lifts and proofs
included) to the frontier item being planned, and sums per side with whether
any run took it by the end; `concolic_side_solver_seconds{fate}` exports the
split; `bench-explore` prints it per target and in the totals, with `--jsonc`
(the nine jsonc-parser targets) and `--focus file:start-end`. The existing
`concolic_frontier_items{status}` gauge already gives the final status counts,
so no separate `items_final_status` series was added. The refinement pass's
own time is not counted, only solver calls.

25 targets (the 16 `bench-explore` ones plus 9 from jsonc-parser), Z3,
seed 1, one run each, on one machine:

| Run | Solver charged | On never-covered sides | Elapsed | Sum of time to plateau |
| --- | --- | --- | --- | --- |
| to plateau | 293 s | 236 s | 428 s | 225 s |
| to plateau, `--tests` | 314 s | 294 s | 438 s | 111 s |
| 60 s | 280 s | 171 s | 966 s | 198 s |
| 60 s, `--tests` | 291 s | 231 s | 966 s | 210 s |

Read literally, the gate is met (the §4.1 ceiling is above 15% of time to
plateau in every run). **The ceiling is much looser than the gate suggests**:

- **It is not a count of unreachable sides.** It is the time on sides no run
  took, which includes feasible sides nobody found. By final item status in
  the plateau run: `deferred` 210 s, `infeasible` 59 s, `seen` 24 s. The
  solver already proved the `infeasible` part unsat, and that part is the
  most §4.1 could save, and only for the sides the executor can also prove.
  The `deferred` part is time on queries the solver gave up on; whether those
  sides are reachable is exactly what is not known.
- **It sits in three targets**: `node/config.ts#loadPort` (54 s),
  `cookie parseSetCookieTarget` (77 s) and `roundTripSetCookie` (106 s)
  hold nearly all of it (54 + 77 + 106 s, each rounded, against 236 s).
  The other 22 targets spend 0.1 s or less each on uncovered sides.
- **What those sides are.** The costliest are the sides after the fifth or
  sixth `;` attribute of a Set-Cookie header (`cookie/index.ts:440` the
  `max-age` regex test, `:448`, `:452`, `:459`) and the `res.length`/slash
  tests in `path-browserify` `normalizeStringArray` (`:54`, `:82`). The
  items' conditions are nested chains such as
  `header.slice(header.indexOf("=", header.indexOf(";", header.indexOf(";", …`
  and `(dir + "/app.conf").slice(…)` concatenations five and more levels deep.
  The queries are deep string terms the solver gives up on. Most are
  feasible in V8 (`priority=low` after five other attributes).
- **Against time to plateau the ratio is not meaningful.** The solver time
  after the plateau (the stop rule waits for 50 more items) counts in the
  numerator and not in the denominator. In the 60 s runs the ceiling is 18%
  and 24% of elapsed time.

§4.2 (directed): `--focus` on `parseSetCookieTarget` (`index.ts:455-475`)
found 371 of 375 charged items "never advanced the focus", 38 s of 38 s, and
on `orderTotal` 14 of 20 items, 25 ms of 42 ms. This is an **upper bound that
cannot gate**: it counts an item as wasted if its own run added no focus
side at that moment, so stepping stones and queries that failed for solver
reasons count as waste too. A real ceiling needs the necessary-condition
facts themselves, which is Phase 2's work.

**Verdict.** The measurement does not say that unreachable sides are where
the time goes. It says the time goes to a handful of sides whose queries are
deep string terms. Two cheap checks followed, both negative:

1. **`jsshaker` oracle (§4.6).** Every `if` side of `cookie/index.ts` (70
   markers) and `path-browserify` (184) was marked with a call, the module
   shaken with its exports as entry points (jsshaker 0.3.1, preset
   `recommended`, branch and constant folding on), and the surviving markers
   counted. Nothing vanished: 0 of 254. A control file shows what this can
   tell: it removed a branch on a constant (`const k = 3; if (k > 5)`) and
   kept `n > 10 && n < 5`, `x.length < 0` and a `typeof` test that cannot
   hold. So the oracle proves only constant-foldable sides, and the result
   says no side is constant-dead. It neither confirms nor refutes the
   uncovered sides, and it shows that a tool at this level is no stand-in for
   the interval and string domains of §3.2.
2. **Do natives block the deferred items (§4.5)?** No. After a run to the
   plateau, `parseSetCookieTarget` has one unmodeled event in total (`Date`
   at `:444`, count 1) and `loadPort` has none. Contracts for `Date` and
   `toLowerCase` would not touch the deferred time. The deferred items fail
   on term depth, not on lost shadows.

Phase 1 stays unbuilt: neither check found dead sides, and the main cost is
queries on deep string terms, which no part of this plan addresses.

Follow-up on those queries (2026-12-04), Z3 only:

- **The queries are long, not deep.** The costliest unknown queries on
  `loadPort` are about 550 per-character conditions on one string
  (`str.at(dir + "/app.conf", k)` for k up to 137 and beyond), median 46 KB
  and up to 2.7 MB, with up to 1,500 `define-fun`s. `SmtTranslator` already
  shares repeated subterms, so naming them is not a new lever.
- **Pinning the first characters of the base string** (the nearest thing to
  "keep earlier attributes concrete") failed: no model in 368 tries on
  `loadPort`, and 63 instead of 66 sides on `parseSetCookieTarget` (README,
  "Keeping a long string's first characters"). Removed.
- **Where the time went was the budget, not the term.** The retries on the
  larger budget (retried deferred items, and open items once the search has
  stalled) cost most of the solver time of the three targets and solved
  nothing there: 55 of 55 on `loadPort`, 138 of 138 on `roundTripSetCookie`.
  Ending that stage after 30 unsolved items in a row (`hardPassPatience`)
  keeps every side and finding on 25 targets and cuts total solver time by
  about a third (README, "Budgets by likelihood of sat"). Turning the hard
  pass off outright halves it but loses a finding on `parseFlag` and sides on
  `parseSetCookieTarget`.
- **What is left** are those same items, unsolved by any budget. They are
  still not known to be unreachable, and the plan's executor would not decide
  them either (the `jsshaker` check above).

### Phase 1: executor plus unreachable sides (§3, §4.1)

- **Files:**
  - `packages/core/src/absexec.ts` (new): bundle AST walker, state, joins,
    calls, budget
  - `absint.ts` (export the domain operations it needs)
  - `session.ts`: build once per bundle and per assumption set; consume in
    `#addToTree`, `#gain`, `coverage*`, `#noteSite` self-check
  - `metrics.ts` (`concolic_absexec_*`: time, steps, unreachable sides,
    gave-up reasons, unsound count)
  - MCP `coverage` and `frontier` output
  - CI summary
- **Options:** `absExec: boolean` in `SessionOptions` (default off until the
  gate), `CONCOLIC_ABSEXEC=0/1`, and `bench-explore --abs-exec`.
- **Tests:** `packages/core/test/absexec.test.ts`, covering:
  - one unit case per construct
  - unreachable sides on `examples/classify.ts`, `examples/refined.ts` and
    `examples/pricing`
  - strict-mode runs of the whole suite with `CONCOLIC_ABSEXEC_STRICT=1`
- **Gates:**
  - zero unsound reports on the corpus;
  - time to plateau not worse on any benchmark target (the analysis time is
    included);
  - better on at least the targets Phase 0 flagged.

### Phase 2: necessary conditions (§4.2, §4.3)

- **Work:**
  - backward pass to `needs`
  - directed-query refinements
  - prefix pruning
  - reach-based ranking replacing `#focusCallDistance` and the line
    distance, with fallback to both
- **Measure:** directed time-to-focus and items tried in directed mode; the
  `concolic ci` wall time on changed regions.

### Phase 3: loop bounds (§4.4)

- **Work:** use `loopBounds` and length `needs` to widen the array or string
  bounds and skip tiers ahead of failure.
- **Measure:** against `--loop-free` and the default. If it wins, delete
  `loops.ts` and the `loopFree` option. If neither pays, delete both.

### Phase 4: placeholders (§4.5)

- **Work:**
  - engine: shadows for contract natives
  - `sym.ts` / SMT translation of `UF` constants with contracts
  - resume: fewer pins (unit tests in `resume.test.ts` with
    `verifyResumes: 1.0`)
- **Measure:**
  - `unmodeled-call` count
  - pinned resumes refused
  - coverage on jsonc-parser and cookie
  - `diverged` rate

### Phase 5: experiments (§4.6)

Each experiment sits behind an option, is measured once and is either kept
or removed. The README records the outcome either way, as it does for the
experiments that did not pay off.

## 9. Risks

| Risk | Mitigation |
| --- | --- |
| JS semantics are wide (coercions, getters, Proxies, prototype changes, exceptions from anywhere) | Top for anything not modeled; abrupt-completion edges on every call and property read of non-input values; strict self-check (§3.4) |
| Source map ambiguity between the AE's positions and engine sites (several pcs at one position) | No verdict when a position maps to more than one site kind or to none |
| Analysis time on large bundles (jsonc-parser) | Per-function budget; cache by bundle hash in `.concolic/cache/absexec.json`, like the solver cache; analyze only functions reachable from the target |
| Assumptions change the initial state | Recompute when assumptions change (they are few); `retract` drops verdicts derived under the retracted assumption, as items found infeasible under assumptions are already reopened |
| Workers and resume interplay | Verdicts are immutable per bundle and assumption set, so they are shared read-only |
| Effort larger than the win | Phase 0 gate; every consumer is behind an option, and the benchmark `--compare` decides |

## Sources

- [Steinhöfel & Hähnle, Abstract Execution (KeY preprint)](https://www.key-project.org/material/AbstractExecution/AbstractExecution.pdf)
- [Steinhöfel, Abstract Execution: Automatically Proving Infinitely Many Programs (thesis)](https://tuprints.ulb.tu-darmstadt.de/8540)
- [Schematic Program Proofs with Abstract Execution (JAR 2024)](https://link.springer.com/article/10.1007/s10817-023-09692-0)
- [Gustafsson et al., Automatic Derivation of Loop Bounds and Infeasible Paths for WCET Analysis using Abstract Execution (RTSS'06)](https://www.es.mdu.se/publications/995-Automatic_Derivation_of_Loop_Bounds_and_Infeasible_Paths_for_WCET_Analysis_using_Abstract_Execution)
- [Anand, Păsăreanu & Visser, Symbolic Execution with Abstract Subsumption Checking (SPIN'06)](https://cs.stanford.edu/people/saswat/research/spin06.pdf)
- [Kuznetsov et al., Efficient State Merging in Symbolic Execution (PLDI'12)](https://www.plai.ifi.lmu.de/publications/pldi12-statemerging.pdf)
- [Jaffar et al., TracerX: Dynamic Symbolic Execution with Interpolation](https://arxiv.org/abs/2012.00556)
- [Daca, Gupta & Henzinger, Abstraction-driven Concolic Testing](https://arxiv.org/abs/1511.02615)
- [Huang et al., BEACON: Directed Grey-Box Fuzzing with Provable Path Pruning](https://www.cse.ust.hk/~charlesz/papers/beacon.pdf)
- [ColorGo: Directed Concolic Execution](https://arxiv.org/abs/2505.21130)
- [Williams, Towards exhaustive branch coverage with PathCrawler](https://arxiv.org/abs/2105.05517)
- [Godefroid et al., Compositional May-Must Program Analysis (SMASH)](https://microsoft.com/en-us/research/wp-content/uploads/2016/02/smash.pdf)
- [Godefroid & Luchaup, Automatic Partial Loop Summarization in Dynamic Test Generation](https://patricegodefroid.github.io/public_psfiles/issta2011.pdf)
- [Saxena et al., Loop-Extended Symbolic Execution](https://bitblaze.cs.berkeley.edu/lese.html)
- [Laursen, Xu & Møller, Reducing Static Analysis Unsoundness with Approximate Interpretation (PLDI'24)](https://cs.au.dk/~amoeller/papers/approx)
- [Jelly](https://github.com/cs-au-dk/jelly), [TAJS](https://github.com/cs-au-dk/TAJS), [SAFE](https://github.com/sukyoung/safe), [JSAI](https://arxiv.org/abs/1403.3996), [jsshaker](https://github.com/kermanx/jsshaker)
- [Prepack overview (SPEjs paper)](https://ranger.uta.edu/~csallner/papers/S%C3%BCsl%C3%BC18SPEjs.pdf)
- [ExpoSE (SPIN'17)](https://www.plai.ifi.lmu.de/publications/spin17-expose.pdf), [Concolic Testing of JavaScript using Sparkplug](https://arxiv.org/abs/2405.06832)
