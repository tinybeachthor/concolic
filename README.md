# concolic

Concolic testing for TypeScript on a patched QuickJS-ng engine, with fork-based
snapshots for speed and an MCP server and library API for guided exploration.

Status: **M5 Node layer and V8 replay**, plus solver speedups and a CI mode (see "Making solving cheap" and "CI"). Parameters typed as numbers, booleans,
strings, literal unions, unions of primitive types (`boolean | "lax"`), plain
objects, arrays, discriminated object unions and optionals (`T | undefined`,
`T | null`, `x?:`) are symbolic. The explorer solves branch conditions with Z3
(raced against cvc5 when installed), rebuilds structured inputs from the models,
and reports throws, timeouts and crashes. An operator or an agent steers it
through the library API or the MCP server: mocks for dependencies, assumptions
on inputs, a focus range, per-branch exploration, triage, path explanations and
vitest export. Solved inputs can resume from suspended processes left at
symbolic branches instead of re-running from the start. Node built-ins are
shimmed, with file reads and `process.env` as symbolic inputs, and every
finding is replayed on real Node (V8) to tell bugs from engine artifacts. Types with methods
(`Map`, `Date`, class instances) and other unions stay concrete. Exploration can start
from the inputs of passing tests and from validation schemas (zod and similar); see
"Starting from tests and validation schemas".

## Layout

| Path | What |
| --- | --- |
| `engine/quickjs-ng/` | QuickJS-ng v0.18.0, vendored, with symbolic hooks (search `CONCOLIC`) |
| `engine/sym/` | Expression store, branch trace and events (`sym.c`) |
| `host/ccrun.c` | Host: loads a bundle once (zygote), forks per run, `__cc.sym*` input natives |
| `host/prelude.js` | JS prelude embedded in the host (console, `__cc` harness API) |
| `packages/frontend` | Reads parameter types (TS compiler API), bundles target + harness |
| `packages/core` | ccrun client, SMT translation, Z3 driver, input paths/models, assumptions, seeds from tests (`capture/`) and schemas, `Session` |
| `packages/mcp` | MCP server over `Session` (stdio); `.mcp.json` registers it for Claude Code |
| `packages/cli` | `concolic ci`: corpus replay plus exploration of changed code, for CI |
| `examples/` | Targets with planted bugs, used by tests and benchmarks; `examples/real/cookie` is jshttp/cookie 2.0.2 (MIT) with oracles |

## How it works

`JSValue`'s 64-bit tag field is split into a 32-bit tag and a 32-bit `sym`
shadow id, so every value carries its symbolic expression at no memory cost.
Arithmetic, comparison, bitwise and string opcodes build expressions when an
operand has a shadow, and conditional jumps record `(site, expression, taken)`.
What a shadow means depends on the value's tag: for primitives it is the value,
for arrays it is the length, and on `undefined`/`null` it marks an absent
optional (the shadow is its "present" variable).

Modeled builtins: `charAt`, `charCodeAt`, `at`, `indexOf`, `lastIndexOf`,
`includes`, `startsWith`, `endsWith`, `slice`, `substring`, `toLowerCase`,
`toUpperCase` (ASCII), `String()`, `Number()` and `parseInt` on digit strings,
`Math.floor/ceil/trunc/abs/min/max`, `RegExp.prototype.test` without the `g`/`y`
flags (compiled to an SMT regex in `packages/core/src/regex.ts`: classes,
groups, alternation, quantifiers, anchors at the ends; backreferences,
lookaround and `\b` stay unsupported), and `for...of` over arrays (the loop
exit is a condition on the length). Other native
calls with symbolic arguments return concrete results and are reported as
`unmodeled-call` events; symbolic object keys and array indexes are reported as
`symbolic-key` / `symbolic-index` events.

Inputs are named by path (`arg0.items[2].qty`, `arg0.items.length`,
`arg0.coupon$present`, `arg0.mode$alt` for the alternative of a primitive
union); the harness walks the schema at run time, and the
controller applies models to those paths (`packages/core/src/inputs.ts`).

Numbers are encoded per query: Int (with Real for `/`) by default, or 64-bit
bit-vectors when the constraints involve bitwise operators. Strings use Z3's
string theory with one SMT character per UTF-16 code unit. Each query is tried
at growing size bounds (tiers): tiny (strings of at most 4 units, arrays of at
most 3 elements), small (numbers within ±10,000, printable strings of at most
12 units), then large (wide numbers, any code unit). Every tier is a bounded
problem, so it is solved as bit-vectors first (see "Making solving cheap").

Each query runs in a fresh solver context (`(reset)`: Z3's string solver slows
down a lot on state left by earlier queries) with a budget of about 1 s per
check (`solverTimeoutMs`). The budget is a resource limit (Z3 `rlimit`, cvc5
`rlimit-per`), so results do not depend on machine load; a wall-clock
watchdog (10× the budget plus 2 s) restarts a solver that stops counting; in the race, once one solver gives up the others get one more budget of time.
When `cvc5` is on the PATH, every query goes to both solvers and the first
decisive answer wins; on string constraints each settles many queries the
other times out on. Queries using Z3-only syntax (`seq.map` for case mapping,
`seq.last_indexof`, `bv2int`) go to Z3 alone. `CONCOLIC_SOLVERS=z3` turns the
race off; `CONCOLIC_SMT_LOG=<file>` appends every query with its time.

## Starting from tests and validation schemas

Without help, a session starts from type defaults and must solve its way
through every check in front of the code that matters. Two sources give it
better starting inputs ("seeds"). A seed is an ordinary run: its path is in
the execution tree, so exploration never solves for it again and spends its
budget on the branch sides nothing has covered. The other sides of seed paths
that added no coverage are solved for once nothing else is left.

### Passing tests

```ts
const s = await Session.create({ file: "src/price.ts", exportName: "price" });
const seeded = await s.seedFromTests();      // runs the project's tests
await s.explore();
await s.suggestions();                       // conditions tests suggest
```

`seedFromTests` (MCP: `seed_from_tests`; CI: `"tests": true`) runs the
project's Vitest and `node:test` tests that import the target, with the
target's module wrapped so that each call records its arguments and outcome.
**It executes the project's test code.** Only calls of passing tests are kept
(calls outside any test: only of files that pass entirely). It then:

- gives opaque parameter parts (`any`, `unknown`, `object`, index signatures)
  the shape of the arguments' types at the call sites and of the captured
  values. Declared types are never narrowed. Arrays longer than 6 raise the
  bound to up to 16.
- runs the calls as seeds and, for the queries around them, widens the size
  bounds to the seed's values (a path through a 40-character string cannot be
  solved within 12 characters). Seeds' values are also tried as answers to later
  queries.
- marks a throw **expected** when a passing test file made the call that threw
  (not code in between that may catch it) and the same error is thrown here.
  This is derived again in each session and never written to the ledger as a
  decision; your own triage wins. A finding is one error type at one source
  location, so another bug reaching the same `throw` counts as expected too.
- reports seeds that behave differently here, usually because the test mocks a
  dependency (the report names the mocked modules; use `mock()`).

`suggestions()` lists input conditions with the evidence for each: the branch
before an asserted throw (negated, and dropped if a passing call breaks it),
ranges common to the passing calls, fast-check generators and `fc.pre`, and
the requirements of a schema a parameter's type is inferred from. **None of
them applies until you pass it to `assume()`**: tests only show some valid
inputs, and untested bugs live outside them.

Options: `root`, `runner`, `timeoutMs`, `nodeArgs` (for `node:test`, e.g.
`["--import", "tsx"]`), and `from` to seed a wrapper from the calls to another
function, matched by argument position.

### Validation schemas

A schema states the shape and the conditions outright, so no tests are needed.
Sessions find schemas that validate a parameter or one of its properties
(`Schema.parse(raw)`, `safeParse`, `v.parse(Schema, raw)`, an ArkType call,
TypeBox `Value.Check`, `ajv.compile(Schema)(raw)`) and parameter types
inferred from one (`z.infer<typeof Schema>`, `v.InferOutput`, `Static`).
Schemas are read through JSON Schema on Node (which imports their modules):
Standard JSON Schema (zod 4 and others) and ArkType directly, zod 3, Valibot,
TypeBox and Ajv through one adapter each (zod 3 and Valibot need
`zod-to-json-schema` or `@valibot/to-json-schema` installed). For each:

- `any` / `unknown` parameters take its shape (bounds and enums do not limit
  the inputs: rejection stays reachable);
- up to 8 inputs built to be accepted (every optional part present and absent,
  each union alternative and enum value; patterns solved) run first, which is
  what gets exploration past `parse` (one a custom `.refine` rejects takes the
  rejection path, and exploration works on from there);
- a validation error thrown by the target's own parse of a parameter is
  expected, if the schema rejects that input on Node too.

`validators: false` turns this off. zod runs without its generated-code fast
path in the engine, whose branches would have no source position.

### Limits

Only arguments are captured, not what tests feed through `fs`, `process.env`
or mocks. Calls from inside the target's own module are not seen, CommonJS
targets are not captured, arguments that are not plain data (class instances,
`Date`, functions) are skipped with the reason, and Jest and Mocha are not
supported. `it.concurrent` tests run one at a time during capture. Schemas
applied to `process.env`, file contents or mock return values are not used,
and wrong-typed values for a schema's fields are not generated.

## Node built-ins

Targets may import Node built-ins; the engine bundle resolves them to shims
in `packages/frontend/shims`:

| Module | In the engine |
| --- | --- |
| `path`, `buffer`, `events` | npm polyfills (`path-browserify`, `buffer`, `events`) |
| `util`, `assert`, `os`, `timers`, `url` | small shims (`format`, `inspect`, `strictEqual`, ...) |
| `fs`, `fs/promises` | reads of files the run has not written are inputs: each read is an optional string (`fs.readFile()#k`, absent = `ENOENT`), each `existsSync` a boolean; writes go to an in-memory map |
| `process` | stand-in; each `process.env` key read is an optional string (`process.env.KEY`); `process.exit()` throws `ProcessExit` |
| anything else (`http`, `crypto`, ...) | loads, but using it throws `concolic: node:<name> is not available` |

Time is virtual and deterministic: `Date.now()` and `performance.now()` advance
only when a timer fires, timers run in order without waiting, and
`Math.random()` is seeded. QuickJS also gets `TextEncoder`/`TextDecoder` and
`structuredClone`.

## V8 replay

Every new finding is replayed on Node: the target is bundled for Node with
real built-ins (only `fs` and `process.env` keep reading the recorded inputs,
and time stays virtual), and the input runs in a fresh process. The verdict
is stored with the finding:

| Verdict | Meaning |
| --- | --- |
| `confirmed` | same failure on V8 |
| `message-differs` | same error type, different message (e.g. shim formatting) |
| `divergent` | V8 does not fail that way: an engine or shim artifact, reported in `engineDivergent`, not as a new finding |
| `error` | the replay itself failed |

Exported tests replay `fs` reads through the same shim (via `vi.mock`) and set
the `process.env` keys the run read.

## Fork and resume

A run can leave suspended copies of itself ("states") at symbolic branches:
the process forks there and the copy waits. To explore a branch side whose
path passes a state, the controller solves for an input, sends the state the
new values of the variables that existed at that point, and the state forks
a resumed run. Before continuing, the resumed run recomputes every live value
that carries a symbolic shadow (frames, objects, arrays, closures, promise
results, suspended async frames, pending jobs) from its expression, using the
same engine operations, then takes the new branch side.

Values that lost their shadow (unmodeled calls, symbolic keys, ...) are
recorded as pins; a resume is only planned when the input also satisfies the
state's pins and keeps its structure (array lengths, optional values, union
variants). That is checked in the same solver call as the plain query, one
layer deeper; otherwise the input runs from the start. Checkpoints are
refused inside native callbacks (e.g. `Array.prototype.map`).

`resume: "auto"` (default) samples fresh and resumed run times and stops
resuming when it is not faster. `verifyResumes` re-runs a fraction of resumed
inputs from the start and compares the traces (tests use 1.0).

```bash
node scripts/bench-resume.ts
```

On `examples/deep.ts` (expensive work before and between branches) exploration
takes about a third of the time; on targets with cheap prefixes auto mode
turns resuming off after a few samples.

## Steering loop

Explore, read the report (new findings, coverage, unmodeled operations), steer,
explore again:

```ts
import { Session } from "./packages/core/src/index.ts";

const s = await Session.create({ file: "examples/pricing/checkout.ts", exportName: "checkout" });
let report = await s.explore({ maxRuns: 100 });     // stops at loadLimits(): no database
await s.triage(0, "expected", "input validation");  // kept in .concolic/ledger
await s.mock("examples/pricing/limits.ts", "loadLimits"); // symbolic return values
await s.assume("cart.length >= 4");                  // TypeScript expression over params
s.setFocus({ file: "examples/pricing/checkout.ts", startLine: 18, endLine: 23 });
report = await s.explore();                          // directed strategy
const bug = report.newFindings[0]!;
console.log(s.explain(bug.firstRun).steps);          // conditions along the path
await s.exportTest(bug.id);                          // .concolic/tests/*.test.ts
await s.close();
```

Other calls: `frontier()` lists unexplored branch sides with the condition each
needs, `exploreItem(id)` tries one, `coverage(file)` shows static branch points
and which sides runs reached, `retract(id)` drops an assumption, `unmock(name)`.

## MCP server

```bash
node packages/mcp/src/main.ts
```

The repo's `.mcp.json` registers it as `concolic` for Claude Code. Tools:
`open_target`, `explore`, `status`, `findings`, `triage`, `replay`,
`frontier`, `explore_branch`, `run_input`, `assume`, `retract`, `mock`,
`unmock`, `focus`, `coverage`, `explain`, `export_test`, `seed_from_tests`,
`suggestions`, `unmodeled`. File paths are relative to
the server's working directory. Exported tests run with:

```bash
npx vitest run --root .concolic/tests
```

`--metrics-port N` (or `CONCOLIC_METRICS_PORT`) serves Prometheus metrics on
`127.0.0.1:N/metrics`.

## Making solving cheap

Exploration time is mostly solver time, so a query is avoided, shrunk or
made easier before it reaches a solver (`Session.#plan` / `#query`):

- **Slicing**: only path constraints that share input variables (directly
  or through other constraints) with the branch being flipped are sent; the
  other variables keep the base run's values, which satisfy the dropped
  constraints. Queries that resume a suspended state are not sliced.
- **Named subterms**: terms longer than 160 characters become content-hashed
  `define-fun`s, so loops that re-wrap the same index expressions produce
  linear rather than exponential text, and identical formulas have identical
  text in every run.
- **Cache**: answers (models, unknowns with their budget) and unsat cores are
  kept in `.concolic/cache/solver.jsonl` and reused across runs, sessions and
  CI jobs. A query containing a known unsat core is unsat without solving; a
  core without size bounds also skips the second (large values) tier.
- **Concretization**: variables under number-to-string conversions are
  pinned to their run values first (the full query is the fallback, and a
  pinned unsat proves nothing). With a focus, once it has been reached,
  inputs no focus branch depends on run concrete: they are not traced at
  all, so traces, frontiers and queries shrink. If the focus stays uncovered
  the session turns this off and re-runs the runs that reached the focus.
- **Search**: uncovered branch sides go first, ranked by how many uncovered
  branches the side guards; a side that failed 4 times (infeasible,
  unknown, diverged) ranks last; `explore({ stopWhen: "plateau" })` stops
  when runs stop adding coverage (or, regardless, after many items in a row
  fail without adding any). The directed strategy ranks by call
  distance to the focus (a name-based call graph of the bundled sources),
  then by line distance.
- **Workers**: `workers: n` solves and runs `n` items at once, each with its
  own solver, recording results in pick order. Several workers turn
  resuming off.
- **Bounded strings as bit-vectors** (`packages/core/src/bvenc.ts`): each
  tier bounds every string's length and every number's range, so a query is a
  finite problem. A string becomes a length plus one 16-bit code unit per
  position; concatenation, `indexOf`, `substr`, `charAt`, comparison,
  `str.from_int`/`str.to_int` and regex membership (an NFA unrolled over the
  positions) become circuits Z3 bit-blasts. Integer widths follow the value
  ranges, so arithmetic never wraps and the encoding is exact within the
  bounds. On logged queries the median sat answer drops from 24 ms to 5 ms,
  and most queries the string theories give up on (parsers re-reading what a
  serializer wrote) are decided. The large tier caps strings at 24 units;
  what the encoding does not cover (`str.replace`, reals, bit-vector
  numbers) goes to the string theory as before. `bv: false` (or
  `CONCOLIC_BV=0`) turns it off.
- **Core lifting**: a bit-vector unsat core includes the size bounds of its
  variables (the encoding relies on them). Without them it is small, and the
  string theory often proves it unsat for every size at once (100 ms budget),
  which settles the item without the bigger tiers.
- **Two passes**: items are first solved with a short budget (150 ms,
  `quickTimeoutMs`) and only the tiny and small tiers. One whose query gives
  up, or is unsat only within those bounds, is `deferred` and retried with
  the full budget and the large tier once no open item is left, or the
  first pass has stopped paying off. `explore({ hardPass: false })` skips the
  second pass.
- **Optimistic solving** (as in QSYM and Kirenenko): when the full query
  fails, a model of the flipped branch alone is run once per branch side. It
  may leave the item's path but often reaches the side from elsewhere; if
  even the branch alone is unsat, the item is infeasible.

- **Gradual refinements** (`packages/core/src/refine.ts`, after the
  refinement types of [Flux](https://flux-rs.github.io/flux/)): each input
  variable gets a refinement in a small domain (number bounds with
  exclusions, a boolean's value, a string's length, prefix, suffix, parts
  and excluded values). A path constraint the domain captures exactly is
  precise; any other is "?" and stays the solver's. A query then goes
  through a loop, each step only if the cheaper ones could not answer:
  1. *refine*: contradicting precise constraints are unsat (a proof, whatever
     the size bounds); variables no "?" constraint mentions get a witness
     value and leave the query; entailed constraints are dropped.
  2. *relate* (`relate.ts`): the compound terms of "?" constraints (an
     `indexOf` position, a character code, a slice's length) are taken as
     unknowns, and what the path says about them is checked as differences
     of integers, string equalities and truth of whole conditions. A
     contradiction there is a proof; on the benchmarks this settles about
     half the unsat queries that would otherwise reach a solver.
  3. *guess*: a witness near the run's values, or a recent solver model, is
     checked against the "?" constraints by evaluating them
     (`evaluate.ts`, with SMT-LIB semantics).
  4. *lazy* (off by default; `refineRounds: 3` turns it on): the solver
     gets the "?" constraints without the string facts; its model is checked
     against them, moved into the refinements if that keeps the "?"
     constraints true (*repair*), and only violated facts are added (one
     round at most while rounds rarely settle queries). On the benchmarks it
     slowed jshttp/cookie's parser (a round that answers can cost more than
     the full query) and gained one branch side on the config loader.
  5. *fallback*: the whole minimized query.

  Unsat is only taken from a subset of the constraints and sat only from a
  model checked against all of them. Bit-vector (bitwise) queries skip the
  pass, and resume queries only drop entailed constraints.

`SessionOptions` switches each off (`slice`, `unsatCores`, `cache`,
`concretize`, `bv`, `optimistic`, `refine`, `quickTimeoutMs: 0`) for
comparison;
`scripts/bench-explore.ts` (`--tests` seeds from `examples/targets.test.ts`)
measures time to coverage plateau and to findings
on the examples and jshttp/cookie, and `--compare` prints the difference to
an earlier run. `scripts/bench-queries.ts` replays logged queries
(`CONCOLIC_SMT_LOG`) through the string theory and the bit-vector encoding
and reports time per outcome and any disagreement (a bit-vector model that
fails the original query, or bit-vector unsat where the string theory finds
a model); `packages/core/test/fixtures/queries/corpus.smt2` is such a log.

## Metrics

`packages/core/src/metrics.ts` keeps Prometheus metrics for the process,
labeled by target (`file#export`): runs and run durations, solver queries by
solver/outcome/tier and their durations, cache hits, watchdog restarts,
portfolio wins, findings, V8 replay verdicts, resume results, unmodeled
operations, seeds (run, skipped, mismatched, answering queries) and test
capture time, query sizes before slicing, after it and after refinement, the
refinement loop (`concolic_refine_*`: queries by resolving stage, queries
decided without a solver, time in the pass, atoms by class, "?" atoms and
undecided checks by op, lazy rounds), explore durations, and
gauges for covered branch sides, frontier items, live states and
concretized inputs of open sessions. `metricsFile` (or
`CONCOLIC_METRICS_FILE`) writes them after each `explore`; the MCP server
serves them with `--metrics-port`; `concolic ci` pushes them to a
Pushgateway when `CONCOLIC_PUSHGATEWAY` is set.

## CI

```bash
node packages/cli/src/main.ts ci --base origin/main --junit concolic.xml
```

`concolic.config.json` lists the targets:

```json
{
  "targets": ["src/parse.ts#parse", { "file": "src/limits.ts", "export": "limit" }],
  "budgetSeconds": 300,
  "base": "origin/main",
  "workers": "auto"
}
```

With `"tests": true` (or `{ "runner": "vitest", "timeoutSeconds": 60,
"nodeArgs": [] }`) the job runs the project's tests once and seeds every target
from them first; their inputs are not stored in the corpus, and throws they
assert do not fail the job. A test run that fails is logged and the job goes on.

For each target the job replays its corpus (`.concolic/corpus/`: inputs that
added coverage or findings, kept between runs), then explores within a share
of the budget: the whole target when it has no corpus yet, otherwise each
region of the bundled sources changed since the merge base with `base`
(directed, stopping at the coverage plateau). Unchanged targets are only
replayed. Afterwards the corpus is minimized and saved. The job fails on
findings hit in the run that are untriaged or triaged `bug` and that V8
confirms (`failOn`); findings triaged `expected`/`ignored` in the ledger do
not fail it. It prints a markdown summary (also to `$GITHUB_STEP_SUMMARY`)
and writes JUnit XML with `--junit`. Keep `.concolic/` in the CI cache so
the corpus, solver cache and ledger carry over.

## Build and test

```bash
npm install
```

```bash
npm test
```

```bash
make test-engine
```

```bash
npm run bench
```

`make` builds `build/ccrun` with only a C compiler and `xxd` (no cmake).
`make test-engine` runs QuickJS-ng's own `tests/` on the patched engine
(`test_std`'s pipe-handler check fails here with or without the patch).

## ccrun protocol

stdin text lines: `run <id> <timeoutMs> <checkpoints> <input-json>`,
`resume <id> <state> <timeoutMs> <checkpoints> <payload-json>`, `drop <state>`,
`ping`, `exit` (`<checkpoints>` is `-` or comma-separated branch depths).
stdout JSON lines: `ready`, `fatal`, `pong`,
`{"event":"checkpoint","state":…,"run":…,"depth":…}` (before the run's result) and
`{"event":"result","id":…,"ms":…,"exit":{…},"body":{"status":"return|throw|timeout|hang|crash|error",…},"sym":{…}}`.
States register by connecting to the zygote's Unix socket in `$TMPDIR`.
