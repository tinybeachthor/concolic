# concolic

Concolic testing for TypeScript on a patched QuickJS-ng engine, with fork-based
snapshots for speed and an MCP server and library API for guided exploration.

Status: **M5 Node layer and V8 replay**, plus solver speedups and a CI mode (see "Making solving cheap" and "CI"). Parameters typed as numbers, booleans,
strings, literal unions, unions of primitive types (`boolean | "lax"`), plain
objects, arrays, discriminated object unions and optionals (`T | undefined`,
`T | null`, `x?:`) are symbolic. The explorer solves branch conditions with Z3,
racing cvc5, Yices2 and STP against it when installed (see "Solvers"),
rebuilds structured inputs from the models,
and reports throws, timeouts and crashes. An operator or an agent steers it
through the library API or the MCP server: mocks for dependencies, assumptions
on inputs, a focus range, per-branch exploration, triage, path explanations and
vitest export. Solved inputs can resume from suspended processes left at
symbolic branches instead of re-running from the start. Node built-ins are
shimmed, with file reads and `process.env` as symbolic inputs, and every
finding is replayed on real Node (V8) to tell bugs from engine artifacts. Types with methods
(`Map`, `Date`, class instances) and other unions stay concrete. Branded
primitives and template literal types are symbolic too, and what they declare
holds for every input (see "Declared refinements"). Exploration can start from
the inputs of passing tests and from validation schemas (zod and similar); see
"Starting from tests and validation schemas".

## Layout

| Path | What |
| --- | --- |
| `engine/quickjs-ng/` | QuickJS-ng v0.18.0, vendored, with symbolic hooks (search `CONCOLIC`) |
| `engine/sym/` | Expression store, branch trace and events (`sym.c`) |
| `host/ccrun.c` | Host: loads a bundle once (zygote), forks per run, `__cc.sym*` input natives |
| `host/prelude.js` | JS prelude embedded in the host (console, `__cc` harness API) |
| `host/models.js` | JS models of natives the engine cannot follow: `RegExp` `exec`/`test`/`replace`/`match`/`search`/`split`, the `String` methods that use them, and `JSON.stringify` |
| `packages/frontend` | Reads parameter types (TS compiler API), bundles target + harness |
| `packages/core` | ccrun client, SMT translation, solver drivers, bit-blaster, input paths/models, assumptions, seeds from tests (`capture/`) and schemas, `Session` |
| `packages/mcp` | MCP server over `Session` (stdio); `.mcp.json` registers it for Claude Code |
| `packages/cli` | `concolic ci`: corpus replay plus exploration of changed code, and comparison with the base revision, for CI; `concolic lint` |
| `examples/` | Targets with planted bugs, used by tests and benchmarks; `examples/real/cookie` is jshttp/cookie 2.0.2 (MIT) with oracles, `examples/real/jsonc-parser` microsoft/node-jsonc-parser (MIT) likewise |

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
`String.fromCharCode`, `isNaN`
(of a string, or of the number `Number()` or `parseInt` read from one, as a
regex on the string),
`Math.floor/ceil/trunc/abs/min/max`, `RegExp.prototype.test` without the `g`/`y`
flags (compiled to an SMT regex in `packages/core/src/regex.ts`: classes,
groups, alternation, quantifiers, anchors at the ends; backreferences,
lookaround and `\b` stay unsupported), `for...of` over arrays (the loop
exit is a condition on the length), the same for an input array that is spread
or applied and for an input `Set` or `Map` that is spread (the size), the
`.length` of an input array that has since grown or shrunk (the input's length,
moved by as much; `arr.length = n` and `splice` are not followed that closely),
and `Date`, `Map` and `Set` (see "Parameter types"). Other native
calls with symbolic arguments return concrete results and are reported as
`unmodeled-call` events; symbolic object keys and array indexes are reported as
`symbolic-key` / `symbolic-index` events. A call through `apply`, `call`,
`Reflect.apply` or a bound function is the call itself: the callee's result
keeps its shadow, and only the `length` of an array-like that is applied is
pinned.

**Models.** A native that is not modeled in C can have a model in JS
(`host/models.js`, registered with `__cc.model(native, fn, flags)`). When the
native is called with a symbolic receiver or argument, the model runs in its
place. It is ordinary traced JS, so its branches on the input are path
conditions and what it returns (slices and concatenations of the input) keeps
its shadows. The regex models are a backtracking matcher over `charAt`: along a
path the match positions are concrete, a character class is one condition (the
engine's `RegExp.prototype.test` on one character), and flipping a condition
asks for an input that goes the other way. A model may decline (the `u`/`v`/`d`
flags, named groups, lookbehind, subjects over 2048 characters): the native then
runs as it would without one. The `JSON.stringify` model writes the text out of
the value's own strings, numbers and booleans, so it also runs when only
something inside an object or array is symbolic; a string is one condition per
character (does it need an escape). It leaves to the native a replacer,
`toJSON`, getters, boxed values and BigInts, more than 8 levels or 500 values,
and strings over 2048 characters. A number that is not an integer can be written
but not solved for, as with `String()`. With the check flag the native also runs
on the plain values, and where the two differ the native's answer is kept and a
`model-divergent` event is recorded. `host/models.js` also loads in Node, where
`packages/core/test/native-models.test.ts` compares every model with its native.
Branches in models are recorded at the call site of the native, in a range of
program counters of their own, and are reported apart (`coverage.models`); the
frontier ranks them after the target's. `CONCOLIC_MODELS=off` runs without
models.

Inputs are named by path (`arg0.items[2].qty`, `arg0.items.length`,
`arg0.coupon$present`, `arg0.mode$alt` for the alternative of a union); the
harness walks the schema at run time, and the controller applies models to
those paths (`packages/core/src/inputs.ts`).

Numbers are encoded per query: Int (with Real for `/`) by default, or 64-bit
bit-vectors when the constraints involve bitwise operators. Strings use Z3's
string theory with one SMT character per UTF-16 code unit. Each query is tried
at growing size bounds (tiers): tiny (strings of at most 4 units, arrays of at
most 3 elements), small (numbers within ±10,000, printable strings of at most
12 units), then large (wide numbers, any code unit). Every tier is a bounded
problem, so it is solved as bit-vectors first (see "Making solving cheap").
The string bounds only say where inputs are looked for: strings can be of any
length ("No length limit" below).

Each query runs in a fresh solver context (`(reset)`: Z3's string solver slows
down a lot on state left by earlier queries) with a budget of about 1 s per
check (`solverTimeoutMs`).

## Solvers

Z3 is required; the others are used when their binary is on the PATH, and
Kissat only when also named in `CONCOLIC_SOLVERS`. All but Kissat are a process
reading SMT-LIB on stdin (`packages/core/src/solver.ts`).

| Solver | Binary | Bit-vector queries (the encoded tiers) | Other queries |
| --- | --- | --- | --- |
| Z3 | `z3` | yes | all |
| cvc5 | `cvc5` | no | all but Z3-only syntax (`seq.map` for case mapping, `seq.last_indexof`, `bv2int`) |
| [Yices2](https://yices.csl.sri.com) | `yices-smt2` | yes, first | booleans, linear integer and real arithmetic, bit-vectors; no strings, and non-linear arithmetic only in builds with MCSAT |
| [STP](https://stp.github.io) | `stp` | yes | booleans and bit-vectors only |
| [Kissat](https://github.com/arminbiere/kissat) (opt-in) | `kissat` | yes | booleans and bit-vectors only |

A query goes to the first solver that covers it; if that has not answered after
50 ms, the others that cover it start too, and the first decisive answer wins.
Once one gives up, the others get one more budget of time. Bit-vector queries
start on Yices (then Z3, STP), the rest on Z3 (then cvc5, Yices, STP): cvc5 is
there for string constraints, where it and Z3 each settle many queries the other
times out on, while Yices is several times faster than Z3 on the logged
bit-vector corpus. A solver that finds it cannot do a query after all (Yices on
non-linear arithmetic) hands it on at once.

Kissat is a SAT solver, so `packages/core/src/bitblast.ts` turns the QF_BV text
into clauses and `kissat.ts` runs one process per check, with a conflict limit
as its budget. To add it, name it, as in
`CONCOLIC_SOLVERS=yices,z3,cvc5,stp,kissat`. Bit-blasting runs on the main
thread.

STP and Kissat report no unsat cores; their unsat queries count as their own
core.

The budget of Z3 and cvc5 is a resource limit (Z3 `rlimit`, cvc5 `rlimit-per`),
so their results do not depend on machine load; a wall-clock watchdog (10× the
budget plus 2 s) restarts a solver that stops counting, and Kissat likewise,
past its conflict limit. Yices and STP have no
per-query limit, so wall-clock time is their budget (3× plus 200 ms). Which
solver wins a race, and so which model a query gets, can vary between runs.

`CONCOLIC_SOLVERS` picks the solvers and their order, for both kinds of query:
`z3` turns racing off, `z3,cvc5` leaves out Yices and STP, `z3,yices` starts
bit-vector queries on Z3. Z3 is added back for a kind of query nothing listed
covers in full. `CONCOLIC_SMT_LOG=<file>` appends every query with its time.

## Parameter types

| Declared type | Inputs |
| --- | --- |
| `number`, `string`, `boolean`, literal unions, enums | symbolic values |
| objects, interfaces, intersections (`A & B`), index signatures | each field; symbol-keyed brands are not fields |
| `T[]`, `[T, ...T[]]` | symbolic length (6 at most), at least the required elements |
| tuples | each position with its own type |
| rest parameters (`...xs`) | passed one argument each, with a symbolic count |
| `T?`, `T \| null`, `T \| null \| undefined` | present or absent; `null` as well as `undefined` |
| discriminated unions | the discriminant picks the variant |
| other unions (`string \| string[]`, `Date \| number`, `{ id } \| { name }`) | `path$alt` picks the alternative |
| type parameters | their constraint (unconstrained: like `unknown`) |
| `Date` | whether it is valid, and its time |
| `Map<K, V>` with primitive `K`, `Set<T>` (and readonly forms) | symbolic size (6 at most), keys and values |
| `Promise<T>`, `AsyncIterable<T>` (and iterators, generators) | the inputs of `T` (of an array of `T`), passed as a promise or async iterable; see [Async](#async) |
| functions, and methods of an interface or object | callbacks: each call returns the next value of an input; see [Async](#async) |

Nothing is generated outside the declared type. What cannot be generated
(`any`, `unknown`, `object`, overloaded functions, classes and subclasses, typed arrays,
`bigint`, weak collections, maps keyed by objects) is listed by `unmodeled()`
as `unmodeled-type`; a union drops such members and keeps the others (at most
one array or tuple, one `Map`, one `Set`, and 8 alternatives; objects must
differ in their required fields or those fields' types). Tests and validation
schemas can say what `any` and `unknown` hold (below).

Variables of an object or collection alternative carry its index
(`arg0$1.width`) only when a union has two alternatives with parts, and so do
fields that variants of a discriminated union type differently; `assume()`
cannot name those from the source. A `Date` is `arg0$valid` and `arg0$time`; a
collection `arg0$size`, `arg0$key[i]` and `arg0$val[i]`. In run inputs they are
written `{ "$date": ms }` (`null`: invalid), `{ "$map": [[key, value]] }` and
`{ "$set": [element] }`.

In the engine:

- **Dates** keep their symbolic time through `new Date(n)`, `getTime`,
  `valueOf`, `setTime`, comparisons and arithmetic, `Math` functions,
  `getUTCHours/Minutes/Seconds/Milliseconds/Day`. Calendar fields, local-time
  getters, setters other than `setTime`, strings and parsing are concrete and
  reported as `unmodeled-call`.
- **Map and Set** lookups (`get`, `has`, `delete`, `set`, `add`) that involve an
  input are recorded as the comparisons they stand for, so a run can be made to
  hit another entry or miss; a miss in an input collection also tries one more
  entry. Past 32 comparisons a lookup is concrete. `size`, iteration and
  `forEach` of an input collection are conditions on its size, as array loops
  are on the length. This applies to a target's own tables too. Lookups by
  object identity are unaffected.

## Declared refinements

A parameter, field or mocked return type may say more than its base type.
Exploration treats that as a precondition, like a literal union: every input
satisfies it, so code only invalid values reach is not explored.

| Type | Read as |
| --- | --- |
| `Refined<number, "n >= 0 && n <= 100">` ([ts-refinement](https://github.com/trvswgnr/ts-refinement)) | the predicate, over the one name it uses; nested `Refined`s add up |
| `Refined<string, NotBlank>` ([ts-refined](https://github.com/jedahu/ts-refined)) | `NotBlank.test`, when it is an expression in the source |
| `` `ord_${string}` ``, `` `sku-${number}` `` | a prefix and suffix, or a regex (numbers: canonical decimals) |
| any other brand (`string & { __brand: "id" }`) | the base type |

Predicates are the expressions assumptions take (comparisons, `&&`, `||`,
`!`, `+ - * %`, `.length`, `startsWith`/`endsWith`/`includes`,
`/re/.test(x)`, `Number.isInteger`). One that cannot be read, or that no
value is found for, is left out and listed by `unmodeled()` as
`unmodeled-refinement`. `typeRefinements: false` (MCP `open_target`:
`type_refinements`) ignores them all. `examples/refined.ts` shows each kind.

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
  values (values of several kinds become a union). Declared types are never
  narrowed. Arrays longer than 6 raise the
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
targets are not captured, arguments that are not data (class instances other
than `Date`, `Map` and `Set`, functions) are skipped with the reason, and Jest and Mocha are not
supported. `it.concurrent` tests run one at a time during capture. Schemas
applied to `process.env`, file contents or mock return values are not used,
and wrong-typed values for a schema's fields are not generated.

## Async

An `async` target is awaited, its microtasks run to the end, and timers fire on
virtual time. A promise that never settles is a `hang`. Beyond that:

- **Unhandled rejections.** A promise that rejects with nobody listening, when
  the microtasks run out, is a finding (`unhandled_rejection`), as Node would
  crash. Work a target leaves behind (timers, mocked calls still waiting) runs
  after it returns, except intervals, and at most 1000 timers; the V8 replay
  and exported tests do the same. A target's own `unhandledRejection` handler
  is not honored.
- **Failing mocks.** `mock(module, name, { fails: true })` (MCP `mock` with
  `fails`) adds an input `mock.<name>$fails#k` per call: when true the call
  rejects (or throws, if sync) a `MockFailure`. Catch, retry and fallback paths
  are reached that way. A `MockFailure` that comes out of the target unchanged
  is triaged `expected`; one nobody handles stays `new`.
- **Completion order.** Calls of mocked async functions settle after the
  microtasks run out. With several calls (and the next timer) waiting, which
  goes first is an input, `mock.$order#c`, so races between them (stale
  responses, a timeout against a load, a bug that needs calls to finish in a
  given order) are explored. At most 6 choices per run; after that the first
  goes first. `interleave: false` (MCP `open_target`) settles each call at once,
  in call order. Exported tests settle the mocked calls by hand in the recorded
  order, with fake timers; findings show `settled_in_order`.
- **Async inputs.** A `Promise<T>` parameter or property resolves to the value
  of `T`; `AsyncIterable<T>` (also `AsyncGenerator` and the iterator forms)
  yields the elements of an array of `T`. In a union with other members, the
  wrapped member is dropped (values could not tell them apart).
- **Callbacks.** A parameter or interface member that is a function (one
  signature) becomes input `mock.cb_<path>#k`: call k returns the k-th value of
  its (awaited) return type; a callback returning `void` does nothing. Class
  instances with methods stay unsupported. With `asyncFailures: true`
  (MCP `open_target`), async callbacks may reject and promise parameters may be
  rejected promises, as inputs `...$fails`.
- **Generators.** A target that returns a generator (sync or async) is drained,
  100 values at most, and the list is its value.
- **AbortController / AbortSignal**, with `AbortSignal.timeout` on virtual time,
  and `timers/promises` with `signal` and `setInterval`.

Limits: `fs/promises` operations and promise or stream parameters settle at
once; captured tests skip promise, stream and function arguments.

## Node built-ins

Targets may import Node built-ins; the engine bundle resolves them to shims
in `packages/frontend/shims`:

| Module | In the engine |
| --- | --- |
| `path`, `buffer`, `events` | npm polyfills (`path-browserify`, `buffer`, `events`) |
| `util`, `assert`, `os`, `timers`, `url` | small shims (`format`, `inspect`, `strictEqual`, ...) |
| `fs`, `fs/promises` | reads of files the run has not written are inputs: each read is an optional string (`fs.readFile()#k`, absent = `ENOENT`), each `existsSync` a boolean; writes go to an in-memory map |
| `process` | stand-in; each `process.env` key read is an optional string (`process.env.KEY`), and so is whether it is set (`"KEY" in process.env`); `process.exit()` throws `ProcessExit` |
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
recorded as pins, and so is each read of a character inside a string
(`charCodeAt`, `at`, `s[i]`): past the end the result is `NaN` or `undefined`,
which has no shadow, so the read must stay inside. A string read in a way that
gives no shadow (`s["1"]`, `s["length"]`, `const { length } = s`,
`for (const i in s)`) is pinned whole. A resume is only planned when the input
also satisfies the state's pins and keeps its structure (array lengths,
optional values, union variants). That is checked in the same solver call as
the plain query, one layer deeper; otherwise the input runs from the start.
Checkpoints are refused inside native callbacks (e.g. `Array.prototype.map`).

Native code can lose a shadow on values it was never handed directly, so
those are pinned too: what a native reads from inside arrays, objects, Maps,
Sets and iterators (`join`, `includes`, sorting without a comparator, a
`JSON.stringify` its model declines), what callbacks, getters and conversions
return to it (`filter`, a comparator, a `replace` function), stored values it
hands back (`pop`, `reduce`), and what an object converts to under `+`
or `==`. Natives that only move values or look at structure (`push`, `map`, `slice`,
`Object.keys`, `Object.assign`) pin nothing for the arrays and objects they
are given; they are listed in `sym_native_moves` (`quickjs.c`). A native
missing from that list only costs resumes, one wrongly in it makes them
unsound.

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
`suggestions`, `unmodeled`, `compare` ([below](#comparing-versions)). File paths are relative to
the server's working directory. `open_target` with `mutate: false` leaves out
[mutation](#mutation). Exported tests run with:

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
  core without size bounds also skips the remaining tiers.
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
  fail without adding any) and mutation finds nothing more (see "Mutation").
  The directed strategy ranks by call
  distance to the focus (a name-based call graph of the bundled sources),
  then by line distance.
- **Run shapes**: the trace only has branches on input data, but a parser
  branches on token kinds, concrete values that earlier symbolic branches
  picked, and breadth first alone ends up enumerating its inputs. The engine
  fingerprints the branches on concrete values, in order (a run's *shape*),
  so inputs the program treats alike share one. Once coverage stops growing
  (by default 10 items in a row added none, which also brings deferred items
  forward), the coverage strategy takes, among items of equal worth on
  covered sides, those of runs with a new shape first, then those of runs
  solved from them, up to two generations on, shallowest first. Where those
  branches never differ between runs, nothing changes. A plateau still counts
  only branch sides and findings, so on a parser `stopWhen: "plateau"` can
  stop while new shapes keep coming. In one measurement the planted bug in
  `examples/tokens.ts` turned up at run 101, and at run 4,329 with
  `shapeGuidance: false`; with `mutate: false` as well it took 434 runs,
  against none in 6,000. The one in `examples/tokens-mini.ts` turned up only
  with both on.
- **Workers**: `workers: n` solves and runs `n` items at once, each with its
  own solver, recording results in pick order. Several workers turn
  resuming off.
- **Bounded strings as bit-vectors** (`packages/core/src/bvenc.ts`): each
  tier bounds every string's length and every number's range, so a query is a
  finite problem. A string becomes a length plus one 16-bit code unit per
  position; concatenation, `indexOf`, `substr`, `charAt`, comparison,
  `str.from_int`/`str.to_int` and regex membership (an NFA unrolled over the
  positions) become circuits the solvers bit-blast. Reads at symbolic
  offsets go through a barrel shifter, and bounded repetitions unroll in
  space linear in their count. Integer widths follow the value ranges, so
  arithmetic never wraps and the encoding is exact within the bounds. On
  logged queries the median sat answer drops from 24 ms to 5 ms, and most
  queries the string theories give up on (parsers re-reading what a serializer
  wrote) are decided. What the encoding does not cover (`str.replace`, reals,
  bit-vector numbers) goes to the string theory, and so does a query whose
  encoding passes 8 million characters of terms: reads from nested
  concatenations take terms per level, so a path that builds strings one
  character at a time can ask for gigabytes, which used to end the process.
  On the benchmarks the largest encoding is about 1 million. `bv: false` (or
  `CONCOLIC_BV=0`) turns it off.
- **No length limit**: the tiers' size bounds are where models are searched,
  not what is claimed. The large tier's strings start at 24 units, or 16 beyond
  a length the path demands (up to 256); starting at 32 to 48 units cost more
  time and reached no more branches. An item is `infeasible` only if that holds
  for strings of every length:
  1. *open tail*: the first 4 units of each string stay exact, its length is
     any a JavaScript string can have, and whether a match, comparison or
     regex succeeds further out is a fresh unknown. Every real string fits
     this, so unsat is a proof; its size does not depend on lengths, and it
     gets 100 ms.
  2. *core lifting* (below).
  3. the *string theory* with no bound on any string, in the full-budget pass:
     it can find strings longer than the tiers hold, but on the cookie and
     config parsers it mostly gives up ([measured](#where-give-ups-end)).

  A query none of these settles is `unknown`.
- **Core lifting**: a bit-vector unsat core includes the size bounds of its
  variables (the encoding relies on them). Without them it is small, and the
  string theory often proves it unsat for every size at once, which settles
  the item without the bigger tiers. Z3 gets 25 ms (it proves most of what
  it can almost at once), cvc5 100 ms. On 442 logged lifts this took 24% less
  time than 50 ms for Z3 and proved 196 instead of 197; without cvc5 it took
  about half the time and proved 149 instead of 153. In an earlier comparison
  on 474 lifts, 250 ms for cvc5 proved 205 instead of 161 but took 56%
  longer. A core that did not lift is remembered in the cache, since the same
  cores come back.
- **Budgets by likelihood of sat**: items are first solved with a short
  budget (150 ms, `quickTimeoutMs`) and only the tiny and small tiers. One
  whose query gives up, or is unsat only within those bounds, is `deferred`
  and retried with every tier and a middle budget (300 ms,
  `mediumTimeoutMs`) once no open item is left, or the first pass has stopped
  paying off. Only what gives up there too gets the full budget, after
  everything else: in a logged benchmark run no bit-vector sat answer took
  longer than about 100 ms, so longer solves mostly end in unsat or unknown.
  On the two cookie round trips, which run out their 60 s, this tries about
  13% more items for the same coverage, settles about 6% fewer (items still
  waiting for the full budget stay `deferred`), and an exploration that
  stops at the plateau may leave a few such items.
  `explore({ hardPass: false })` skips both retries, `mediumTimeoutMs: 0`
  the middle one. Once the first pass has stalled, open items are also
  solved on the middle budget (the same larger-budget stage), and
  `hardPassPatience` (default 30, env `CONCOLIC_HARD_PATIENCE`, `off` to
  disable) ends the stage for the rest of the call when that many items in a
  row are still unsolved, neither reached by a run nor proven infeasible.
  It exists because the stage cost most of the solver time of three targets
  and found nothing there: `loadPort` 55 of 55 items and
  `roundTripSetCookie` 138 of 138 stayed unsolved (about 9 s and 74 s).
  Z3 only, no resume, to the plateau, 25 targets (the 16 of
  `bench-explore` plus jsonc-parser), same sides and findings on every one
  in two runs: total solver time 91 and 94 s against 121-160 s in five runs
  of the base (the spread is machine load), `loadPort` 8-9 s to 3.8 s,
  `roundTripSetCookie` 72-89 s to 43 s. With resume on: 77 and 80 s against
  90 and 108 s, and with `--tests` 121 s against 168 s; sides vary from run
  to run on `parseSetCookieTarget` and `locationTarget` in the base too
  (`parseSetCookieTarget` with `--tests`: 62, 65, 66 sides on the base, 66,
  66, 66 with 30). 20 is too few: `parseSetCookieTarget` goes from 66 sides
  to 64 in the one run made (the same as no hard pass at all, which also
  loses a finding on `parseFlag`).
- **Optimistic solving** (as in QSYM and Kirenenko): when the full query is
  unsat or gives up, a model of the flipped branch alone is run once per
  branch side. It may leave the item's path (an unsat path cannot be
  followed) but often reaches the side from elsewhere; if even the branch
  alone is unsat, the item is infeasible.

- **Leaving loops out** (`packages/core/src/loops.ts`; off by default,
  `loopFree: true` turns it on): a trace is one path, so a failed query may
  only mean the loops on it went round the wrong number of times. Before the
  branch-alone attempt, a side that is still uncovered is asked for without
  the conditions of the loops on the path (calls made from a loop body count
  as the loop). Unsat proves the item infeasible, since the query is only
  weaker; a model is run as a plain input. At most twice per branch side.
  This does not make exact queries cheaper (dropping loop conditions and
  then falling back to the full query was slower on the logged corpus), and
  it cannot add iterations to a value the loop accumulates, such as a
  running total. Invariants for the integers a loop computes (bounds the
  path entails, a counter's stride) in place of their terms were tried too
  and removed: of 29 such queries per benchmark run none gave an input that
  reached its side. It is off because it does not pay on the benchmarks
  (stopping at the coverage plateau, one run each way): no added coverage or
  findings, and the config loader lost 6 branch sides (35 to 29, in each of
  three runs). Its runs change the search path and the plateau comes before
  those sides; with a fixed 30 s budget both reach 35. Of 92 attempts, 7
  took the wanted side and none proved an open item infeasible.
  `parseDuration` reached its plateau about twice as soon.

- **Keeping a long string's first characters** (tried, removed): for an
  item whose path has 40 or more conditions, ask first for a model that
  keeps all but the last half, then all but the last 15%, of each long base
  string (`str.prefixof` of the base value), since the base run already
  satisfies the conditions on those characters. The slow queries on
  `loadPort` and the cookie parsers have one string variable and hundreds of
  per-character conditions, so pinning by variable (what concretization
  does) leaves nothing to free; this pins by position. 368 attempts on
  `loadPort` found no model and solver time rose (9.2 to 14 s);
  `parseSetCookieTarget` found 285 models, covered 63 sides instead of 66
  and used 117 s of solver time instead of 51; `roundTripSetCookie` has
  no string long enough. Sharing repeated subterms in a query was not the
  gap: `SmtTranslator` already names them with `define-fun`, and the
  unknown queries of those three targets have a median of 4 (`loadPort`), 82 and 1,584 of them.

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
     of integers, string equalities and truth of whole conditions. Facts
     that hold only under a condition are then applied until nothing new
     follows: where a found `indexOf` position can be, how long a slice is,
     the order of two occurrences of a character, and where the parts of a
     concatenation lie, so that a character cannot be inside a literal or a
     regex-checked part that does not hold it, and a slice of literal text
     is known. A contradiction there is a proof, for strings of every length.
  3. *abstract* (`absint.ts`, integer queries): terms are evaluated over
     abstract values (numbers as intervals with a congruence, strings as
     parts with a length range and character sets), so a constraint such as
     `(name + ";").charCodeAt(k) === 61` says something about `name`. A "?"
     constraint that can only go the other way is a proof of unsat; one the
     precise constraints entail is dropped. Each remaining one is also read
     backwards into necessary facts about its variables (a character at a
     position, a length range, a residue), which with the ranges `relate`
     derives can expose further contradictions. What conditions say about
     single characters is also kept per string, strings the target built
     included, and an anchored regex on a slice of one is followed through
     those positions: digits a scanner checked one by one are proven to be a
     number without the solver.
  4. *guess*: a witness near the run's values, a value that also meets the
     facts learned backwards, or a recent solver model is checked against the
     "?" constraints by evaluating them (`evaluate.ts`, with SMT-LIB
     semantics).
  5. *lazy* (off by default; `refineRounds: 3` turns it on): the solver
     gets the "?" constraints without the string facts; its model is checked
     against them, moved into the refinements if that keeps the "?"
     constraints true (*repair*), and only violated facts are added (one
     round at most while rounds rarely settle queries). On the benchmarks it
     slowed jshttp/cookie's parser (a round that answers can cost more than
     the full query) and gained one branch side on the config loader.
  6. *fallback*: the whole minimized query. The bit-vector encoding also
     gets the ranges step 3 inferred from the path (`refineHints`), so it
     builds shorter strings and narrower numbers, and a tier the path rules
     out (say, a string of at least 5 units in the tiny tier) is skipped.
     Ranges are never part of the query: its cache key is unchanged, and an
     unsat core lists the constraints a range follows from.

  Declared refinements and assumptions that are facts about single variables
  (`n <= 40`, `id.startsWith("ord_")`) are part of the refinements, so they
  take part in every step; the solver answers for the others.

  Unsat is only taken from a subset of the constraints and sat only from a
  model checked against all of them. Bit-vector (bitwise) queries skip the
  pass, and resume queries only drop entailed constraints.

**Does the pass pay?** (measured, kept) Yes, on the nine jsonc-parser targets,
where it takes longest, and no stage of it costs more than it saves. Main
`61bfb4d`, Z3 only, `--no-resume`, `--until plateau`, three runs with the pass
and two without (`--no-refine`), back to back. With Z3 only the exploration is
deterministic: sides, edges, runs and findings repeated exactly (solver calls
differed by up to 4 under load); only the seconds move with the machine.

| | sides | findings | to plateau | elapsed | solver (calls) | in the pass |
|---|---|---|---|---|---|---|
| pass on | 1,677 | 3 | 19-20 s | 69-73 s | 12 s (1,025) | 7.0-7.3 s |
| `--no-refine` | 1,715 | 3 | 108-154 s | 169-250 s | 99-141 s (about 11,300) | - |

The pass answers 7,105 of 7,766 queries without a solver. "In the pass" is the
pass's own time with the solver calls left out; it does include the in-process
branch-distance search, and not the building of the query (slicing,
translation), which the elapsed times cover. `bench-explore` now prints it by
what ran (`pass by phase`) and by the stage the query ended in. A figure of
tens of seconds on one target means the machine slept inside the pass, not a
slow pass: a profiling run during which the Mac slept showed 37 s in the pass
on `modifyItemTarget` (the 74 s on these targets seen on 2026-12-12 was most
likely the same; it did not reproduce).

Where the 7.1 s goes: the abstract stage 5.3 s (it decides 2,619 queries, all
unsat, at 1.9 ms each), relate 1.1 s, refine 0.5 s, guess 0.1 s. The cost
grows with the path: queries of 300 to 1,000 atoms are 11% of them and 55% of
the time (4.4 ms each on average), and the 78 longer ones 6%; none takes more
than 25 ms. Switching a stage off (one
run each; a solver call it would have spared costs 14.5 ms on average):

| stage off | elapsed | solver (calls) | in the pass | sides |
|---|---|---|---|---|
| none | 69 s | 12 s (1,025) | 7.1 s | 1,677 |
| relate | 73 s | 14 s (1,145) | 8.4 s | 1,678 |
| guess | 118 s | 40 s (4,110) | 20 s | 1,700 |
| abstract | 174 s | 109 s (7,710) | 5.7 s | 1,692 |
| relate and abstract | 164 s | 104 s (9,011) | 2.6 s | 1,704 |

Relate pays little (it saves about 4 s of 70, and abstract finds most of what
it finds, at more cost). Skipping the abstract stage for paths over 300 atoms,
the obvious limit, saved 2.2 s in the pass and cost 42 s of solver time
(106 s elapsed, 2,086 calls); no limit was built.

Against `--no-refine` the pass ends 38 sides short of 1,715 (it loses 59:
`locationTarget` 22, `modifyPropertyTarget` 30, `modifyItemTarget` 6,
`treeTarget` 1, and gains 21 on `differentialTarget`, `formatTarget`,
`scanTarget` and `commentValueTarget`), with the same findings. They are not wrong proofs: the guess stage answers
with a value near the run's (`"/"`), where Z3 happens to return `"/ "`, and
only the longer text reaches the scanner's `text.charCodeAt(pos + 1)` after a
`/`, a branch no run discovers while that index is out of range. Switching
guess off gets them (`locationTarget` 195 of 198 sides instead of 170 of 172)
at 118 s instead of 69.

A CPU profile (jsonc-parser, pass on) puts the pass at 5.5 s of 23 s of busy
time. Not done: in `propagate`, recording which constraints narrowed each
variable is 17% of the pass and is only needed by the fallback stage's hints;
and `#pick` and `#pickSeed` in `session.ts` take about 5 s, as much as the whole
pass. Not measured: the cookie targets (the 12 other default targets spend
under 0.2 s in the pass). The pass itself is unchanged, so there was nothing to
re-check on the 25 targets; the switches used here (a stage off, a cap on
atoms) were local patches and are not in the code.

Stochastic local search (a probabilistic solver) does not help here: the
search finds models but cannot prove unsat, and unsat and unknown queries
are most of the solver time. Measured on logged queries (Z3 5.1.0),
`qfbv-sls` and `sls-smt` solved 43 and 46 of 66 satisfiable ones, more slowly
in total than bit-blasting, which solved all of them; 32 sampled queries that
had given up turned out unsat given 30 s; and `smt.sls.enable` changed
nothing measurable.

**Giving up proofs** (tried, removed): guidance does not need to know that a
side is unreachable, so an option skipped the checks made only for that (the
open-tail proofs, core lifting and the query without string bounds). Those
checks are 28% of solver time on the 16 `bench-explore` targets (Z3 only, no
resume, to the plateau), but the time did not come back: the items they would
have closed were retried on the large tier, and total solver time went from
139 and 144 s to 144 and 150 s in two runs each way. All runs covered the
same 437 sides with the same 20 findings. Time to plateau on the targets that
finish fell 15% on those 16 (5.3 to 4.5 s), but the jsonc-parser targets take
36 s to plateau and spend 0.1 s on proofs, so over all 25 it could gain about
2%. On the finishing targets all but 1 of 21 s of solver time comes after the
last finding, so a faster solver would not show those bugs sooner. Turning
the retries off too (`--no-hard-pass`) halves solver time (144 to 71 s, one
run) but loses the planted finding in `parseFlag` and 3 branch sides.

[Z3-Noodler](https://github.com/VeriFIT/z3-noodler) 1.8.2 (a string solver
built on Z3 5.1.0) is not in the portfolio: it would not pay. Measured by
replaying 8,778 distinct queries logged from main `f972f93` on all 25
benchmark targets (default solvers, resume off; 7,443 of them the path
conditions a run's own input satisfies, so known sat):
- No wrong answer: no unsat on a known-sat query, every sat model checked in
  Z3, no disagreement with Z3 or cvc5. It does still answer sat for issues
  [565](https://github.com/VeriFIT/z3-noodler/issues/565) and
  [578](https://github.com/VeriFIT/z3-noodler/issues/578), hangs on
  [568](https://github.com/VeriFIT/z3-noodler/issues/568) and crashed on 14
  `roundTripSetCookie` queries, so a sat answer would need its model checked.
- No gain: it settles about as many queries as Z3 and fewer than cvc5 (917
  queries: 471, 472 and 568). Joining the portfolio after 50 ms would have saved
  1.5 of 61 s of solver time, 5% on `roundTripSetCookie` and nothing on any
  other target. No branch side needs its model. Of the 20 queries the
  portfolio gave up on, it settled none, even with 8 s (cvc5: 2).
- Why: after the bit-vector encoding, the string rules and the search after a
  give-up, almost nothing is left for another string solver, and most solver
  time is slow bit-vector unsat queries.
Revisit it only for a target whose queries stay unknown after the search.

[Bitwuzla](https://bitwuzla.github.io) 0.9.1 and Lean 4's `bv_decide` (through
[Leanwuzla](https://github.com/hargoniX/Leanwuzla), Lean 4.36.0) are not in the
portfolio either. `bv_decide` is the part of Lean that fits here: it hands
bit-vector goals to a SAT solver, and Lean has no solver theory of strings.
Measured by replaying the 2,007 bit-vector queries of the 25 targets (main
`c52482c`, resume off) one solver at a time and simulating the race; the bar was
10% of solver time on two targets:
- No wrong answer: no sat/unsat disagreement, and 4,013 sat models checked in
  Z3 (85 more timed out unchecked).
- Bitwuzla settles 1,563 within a query's budget (Yices 1,937, STP 1,845, Z3
  1,354). Added to the race it would save 0.4% on `roundTripSetCookie` and
  nothing elsewhere. It settles none of the 56 that Yices, Z3 and STP all miss.
- `bv_decide` takes 0.3 s just to start, more than a query's budget in the
  first pass, and returns no model or unsat core. With its limits lifted it took
  1.3 to 26 s on eight unsat queries that Yices settles in under 0.1 s. Even
  without the start-up it would save nothing.

Writing the program as a lambda term and reducing it with interaction nets (HVM,
with superposed inputs) was not built: the engine records one path as a graph of
operators, not a term for the whole program, and enumerating inputs cannot prove
a string branch unreachable. The part that carries over (evaluate a path
condition on partly known inputs, and refine only what it reads) was sized
first: the runs ended with 10 uncovered branch sides that still had deferred
items, at most 9 on any two targets, and the bar was 10.

`SessionOptions` switches each off (`slice`, `unsatCores`, `cache`,
`concretize`, `bv`, `optimistic`, `refine`, `refineHints`, `shapeGuidance`,
`quickTimeoutMs: 0`, `mediumTimeoutMs: 0`) for comparison;
`scripts/bench-explore.ts` measures time to coverage plateau and to findings
on the examples and jshttp/cookie, with solver time by tier and the part that
gave no model (`--loop-free` turns that attempt on,
`--tests` seeds from `examples/targets.test.ts`, `--no-mutate` turns off mutation
and `--seed N` picks its sequence, `--no-resume` turns off resuming), and
`--compare` prints the difference to an earlier run. `scripts/bench-queries.ts` replays logged queries
(`CONCOLIC_SMT_LOG`) through the string theory and the bit-vector encoding
(`--bv-solver` picks who solves the latter, Kissat included) and reports time per outcome and
any disagreement (a bit-vector model that fails the original query, or
bit-vector unsat where the string theory finds a model);
`packages/core/test/fixtures/queries/corpus.smt2` is such a log.

### Where give-ups end

The full-budget pass does not reach `deferred` items: on all 25 targets, run to
the plateau, no query ran at the full budget. With
`CONCOLIC_HARD_PATIENCE=off` on `loadPort`, `parseSetCookieTarget` and
`roundTripSetCookie` still none did, coverage was the same, and solver time went
from 3 to 55 s on `loadPort` and 135 to 216 s on `roundTripSetCookie`. Asking
again at the full budget, after the run, for all 298 items left deferred on those
three proved 68 infeasible, left 229 unknown and 1 diverged, and reached no new
side, in 680 s (the runs themselves used about 180 s of solver time).

In those retries the string theory, with no length limit, gave up on 191
distinct queries. Given 10 s instead of 1, Z3 5.1.0 and cvc5 1.4.0 settle 31.
The reasons differ by target:
- `parseSetCookieTarget` (29): there is nothing to prove. Every query has an
  input of 28 to 160 units (checked in Z3; each takes the side it was solved
  for when run), longer than the large tier allowed it (24 to 109: what the
  path demands plus 16). 15 need at most 8 units more, 23 at most 32 more. One
  input covers a side the run had not: `priority === "medium"`.
- `loadPort` (108): no input up to 160 units. A median query has 543 assertions,
  of which 1 to 4 conflict; on the 64 where that conflict could be cut out, the
  two solvers settle 24 of the whole queries and 57 of the conflicts alone.
  Given 2 s instead of 100 ms, the open tail proves 58 of the 108: 2 with its 4
  exact units, 56 only with 16 to 128 (median 167 ms).
- `roundTripSetCookie` (54): no input found. The conflict sits after a string of
  any length (in one, the path says the character before the first `;` is a
  space, and it is always the last of the encoded value), so no number of exact
  units proves it (none up to 128). cvc5 proves 36 of the 54 conflicts alone
  and 1 of the whole queries, Z3 1 of the conflicts. Placing the `;` is the
  hard part: with each `indexOf` in the smallest query written out as its
  position, cvc5 answers in 27 ms instead of not at all.

Not tried: a larger `bvStrSpare`, the large tier's 16 units beyond what a path
demands. Three of the queries for `priority === "medium"` have an input within 8
units more; bit-vector answers at 40 to 64 units took 0.1 to 1 s here, against
a middle budget of 300 ms. The earlier test of longer strings raised the
starting length, not this allowance, so what a larger one costs is unmeasured.

### Choosing the next item

A CPU profile of `treeTarget` and `differentialTarget` (jsonc-parser, Z3 only,
`--until plateau --no-resume`; 14.4 s of busy CPU in a run of 27 s) put
`#pick` at 2.8 s and `#pickSeed` at 2.3 s of self time: 5.8 s with their
helpers (`compare`, `capped`, `uncovered`, `#gain`, `#isLibrarySite`,
`#plateaued`), 40% of the busy CPU and about as much as the refinement pass
(5.5 s). Both scanned everything on every call:

- `#pick` walked every item for each pick. On `treeTarget` that is 2,205 picks
  over 42,000 items on average (93 million visits), and 1,019 of the picks
  found nothing: once the search has stalled, the larger-budget stage asks for
  deferred items first, whether or not any exist. The ones that found an item
  had the winner among a few hundred, on the sides ranked best (650 on
  average).
- `#pickSeed` walked every decision of every seed run for each of the seeds a
  mutation round takes: 68 million decisions in 268 calls, 1,700 per run, for
  paths that have a few hundred distinct sides, with coverage unchanged between
  the picks of a round.

What changed, without changing which item or seed is picked:

- The items are indexed by branch side, then status (`frontier.ts`); an item's
  `status` is an accessor that moves it in the index, so no assignment can
  leave it behind. A pick ranks only the sides with an item of the status asked
  for, then compares the items of the best-ranked sides. Items that tie take the
  lowest id, as the scan in id order did. `#plateaued` asks the index too.
- `#pickSeed` lists the distinct untaken sides of a run once, and keeps their
  summed worth until the count of covered sides changes (the only thing that
  changes a covered flag, and what `#gain` is memoized on).
- Whether a site is in a dependency or a shim is memoized.

Checked by running the old scans next to the new code and comparing at every
call (an environment switch that is not in the code): 13,203 picks, 364 plateau
tests and 2,868 seed picks on the nine jsonc-parser targets, 5,422, 86 and 732
on the 16 default ones, 12,028, 429 and 2,768 with four workers (a batch
excludes the items already in it), 2,596 with a focus (the directed strategy),
8,083 on `dfs`, `bfs` and `skipCovered` runs of three targets; the tests fail
the same five as on main (two in `resume.test.ts`, three in `speed.test.ts`).
No difference. Runs, sides, edges, mutants, finding keys and stop reasons are
the same on all 25 targets in every run. The number of solver calls is not part
of that: it varied from run to run on the same code (993 to 1,039 on the nine
jsonc-parser targets on main).

Measured in CPU of the process (`cpuMs` in `bench-explore`, user plus system,
not the solvers' or the engine's), not wall time:

| nine jsonc-parser targets | main (3 runs) | now (2 runs) |
| --- | --- | --- |
| node CPU, all nine | 38.2 s (35.6 to 39.6) | 24.7 s (24.7, 24.7) |
| `treeTarget` | 10.4 s | 6.2 s |
| `differentialTarget` | 5.9 s | 3.9 s |
| `stripCommentsTarget` | 5.1 s | 2.5 s |
| `formatTarget` | 3.9 s | 2.6 s |
| `scanTarget` | 3.6 s | 2.8 s |

(medians of the runs per target.) The profile of the two targets: pick
and its helpers 5.8 s to 0.6 s, busy CPU 14.4 s to 8.7 s. The 16 default
targets spend their time in the solvers, not in picking: node CPU is unchanged
within noise (14 to 15 s against 13 to 14 s for the 14 quicker ones, 17 s
against 17 s for `parseSetCookieTarget` and `roundTripSetCookie`).

What is left of picking is 1.3 s of 19.8 s of busy CPU over the nine targets,
0.6 s of it in `#untakenGain` summing the sides of every seed after coverage
grows. A side's worth only falls as coverage grows, so the old sum is an upper
bound and seeds that cannot beat the best could be skipped; not built.

Runs that overlapped a sleep of the Mac were thrown away (solver time of
thousands of seconds, fewer sides): CPU time is not touched by sleep, wall time
and the solvers' budgets are.

## Mutation

The frontier only holds branches on symbolic data. Where that is lost (an
unmodeled call, a symbolic key), or where code branches on values it derived
from the input (a parser over token kinds), no condition leads further. So once
solving alone stalls, exploration also runs random changes of earlier inputs
(`packages/core/src/mutate.ts`). It is on by default; `mutate: false` turns it
off and `mutateSeed` picks the sequence.

- **Coverage**: the engine counts every conditional jump it executes, symbolic
  or not (`cov` in the trace). Building the inputs does not count.
- **Changes** stay inside the schema: strings gain, lose and splice text,
  mostly the program's own literals (`dictionary.ts`), those near untaken
  branches first; numbers and dates move to boundaries and literals; lengths,
  Map and Set entries, optional values and union variants change. Variables an
  assumption names keep their value, and declared refinements and templates
  are left alone.
- **Seeds** are runs that executed something first, preferred by what their
  untaken sides guard and by how few mutants they have had. Inputs from tests
  and validation schemas count too, except while there are assumptions, which
  they need not satisfy.
- Mutants run untraced (about 0.8 ms, mostly the fork). One that executes a
  new branch side, or fails in a new way, is run again traced and joins the
  tree like any other run, so the solver continues from it.
- **Schedule**: nothing is mutated until the plateau condition first holds (see
  "Search" above; also when the frontier runs out), so up to there the search
  is the same as without mutation. From then on 32 mutants run after every 16
  solver items, sooner (down to 2) while rounds find things and later (up to
  256) while they do not. Where exploration would stop, a round follows every
  item until mutants stop finding anything: `plateauRuns` in a row (50) if
  none has found anything yet, five times that once one has.

**Measured** against commit 1ff2802 with `CONCOLIC_SOLVERS=z3` and resume off,
to the plateau and for 30 s. The schedule was chosen with seeds 1-3 and then
checked with seeds 4-6, on the same targets. jsonc-parser is
microsoft/node-jsonc-parser with oracle wrappers, not yet in this repository.

| Branch sides covered | without | seeds 4, 5, 6 |
| --- | --- | --- |
| cookie `parseSetCookieTarget`, to plateau | 48 | 65, 65, 65 |
| config loader, to plateau | 35 | 47, 43, 42 |
| jsonc-parser, 9 targets summed, to plateau | 1318 | 1616, 1656, 1593 |
| jsonc-parser, 9 targets summed, 30 s each | 1505 | 1704, 1738, 1708 |
| cookie `roundTripSetCookie`, 30 s | 108 | 110, 110, 110 |

- **On a later base** (847c69e), one seed to the plateau: no target covered
  fewer sides or lost a finding; the config loader went from 31 to 42,
  `parseSetCookieTarget` from 48 to 67 and the jsonc-parser sum from 1322 to
  1653.
- **Findings** the runs without it did not make: unterminated block comments in
  jsonc-parser breaking the comment oracles, a cookie `Path` with a trailing
  space not surviving the round trip, and, with some seeds, the planted bug of
  `examples/tokens-mini.ts`.
- **No losses**: no target covered fewer sides or lost a finding, except
  `roundTripSetCookie` to plateau, which hits the 30 s limit before mutation
  starts: one run without it got 110 sides and a finding, the others 108.
- **Time to coverage**: on all 24 targets the inputs were the same, in the
  same order, up to where the run without mutation stopped. Twelve quick
  targets timed nine times each, alternating, took 0.94-1.03 of the time
  (medians; 1.00 summed).
- **Stopping comes later**. Where mutants find nothing: under 0.25 s on small
  targets, about 1 s on `examples/deep.ts`, whose runs are slow. Some targets
  spend longer without covering more sides (`parseCookieTarget` 1.0 to 2.3 s,
  `roundTripCookie` 16 to 22 s, `tokens-mini` 0.15 to 2.4 s). Where finds keep
  coming, exploration uses its time budget: the config loader 1.6 to 22 s,
  `parseSetCookieTarget` 1.7 to 28 s, jsonc-parser targets from under 2 s to
  as much as 30 s. `concolic ci` keeps inputs that execute new sides too, so
  its corpora are larger.
- **Run limits**: at 200 runs and 20 s (the MCP server's defaults) no target
  lost sides or findings, neither with resume off and Z3 alone nor with the
  default settings (the two round trips left out of the latter). Where mutation
  finds things, such explorations take longer: `parseSetCookieTarget` 14-20 s
  instead of 2 s, jsonc-parser targets up to 12 s instead of under 3 s.
- Starting rounds from the first item was tried before: it delayed full
  coverage on easy targets and lost sides on two others.
- **Limits**: a branch that needs several particular edits at once, with
  nothing new executed in between, is as unlikely as that sounds (`===`
  between strings gives no partial credit). Not measured: focused exploration,
  `concolic ci` itself, and several workers.

## Comparing versions

CI fails on throws, crashes, timeouts and oracles. A change that silently
returns another value fails nothing. So for a changed target the job also runs
the base revision's version (the merge base with `base`, extracted with
`git archive` into `.concolic/base/<sha>`, the newest four kept) and the
changed version on the same inputs, and reports where their results differ.
A difference is a question for a person or an agent, since every intended
change is one: it fails the job only with `compare: { fail: true }`.

- **How.** The harness imports both versions and calls each with the same
  arguments, then compares the results with ordinary code
  (`packages/frontend/src/compare.ts`: arrays in order, objects by keys, Map
  and Set in insertion order, Date by time, NaN with NaN, 0 with -0,
  functions never different). A difference throws `BehaviorChange`, so it
  is a finding like any other, with a solver-flippable branch behind it.
  `symReuse` makes the two argument builds share one set of symbolic
  variables; the clock, `Math.random` and timers are reset between the
  versions, and a mocked dependency returns the same values to both.
- **Inputs.** The runs of the exploration that added coverage or findings,
  run on both versions. With `search: true` the solver also looks for inputs
  where results differ, directed at the changed lines first.
- **Confirmation.** A difference is reported only when both versions, replayed
  in separate Node processes, still differ (the same kind of error on both
  sides counts as agreement). Engine-only differences are counted as
  `unconfirmed`.
- **Not compared**, and counted in the report: no such function, file or
  required parameter at the base; changed parameter types; nothing the target
  is built from changed; runs that time out, crash or read files or the
  environment (the versions' reads cannot be told apart). A change in
  `node_modules` alone, or one that changes its arguments in place, is not
  seen. Inputs come from the changed version's types.
- **MCP.** `compare` (`base`, `time_ms`, `max_runs`, `search`, default on
  here since it is asked for) runs the same on the open target and leaves the
  open session as it was.

Measured with `scripts/bench-versions.ts`: 138 one-edit mutants of 20 targets
(the `examples/` functions, `real/cookie`, `real/jsonc-parser`: a changed
operator, a number, a string, a condition, a deleted statement), Z3 only,
seeds 1-3. A mutant counts as caught if the arm reports a new finding or a
confirmed difference.

| arm | seed 1 | seed 2 | seed 3 | mean |
| --- | --- | --- | --- | --- |
| CI as it was (explore the changed line) | 14 | 16 | 14 | 10.6% |
| compare, inputs only (default) | 83 | 74 | 74 | 55.8% |
| compare, with solver search | 95 | 94 | 91 | 67.6% |

No false alarms on a comment-only change of any target, no difference
unconfirmed on Node. The search found 12 to 20 mutants per seed that neither
other arm did, so it is worth `search: true` where the time exists: it used
the whole 10 s given on the cookie and jsonc targets (about as long as the
exploration), against about 1.2 s for the inputs. It does little for the
cookie and jsonc parsers (2 to 4 of 12 `parseCookie` mutants, 1 to 3 of 14
`parseSetCookie`), where the changed value depends on long strings the solver
gives up on. That is why it is off by default: its gain over inputs only
(11.8 points) passed the 5-point gate, its time (up to 40% of a target's share) did not
pass the 10% one.

## Metrics

`packages/core/src/metrics.ts` keeps Prometheus metrics for the process,
labeled by target (`file#export`): runs and run durations, solver queries by
solver/outcome/tier and their durations, cache hits, watchdog restarts,
portfolio wins, findings, V8 replay verdicts, resume results, unmodeled
operations, mutants run and kept, loop-free attempts, seeds (run, skipped,
mismatched, answering queries) and test capture time, query sizes before slicing, after it and
after refinement, the refinement loop (`concolic_refine_*`: queries by resolving stage, queries
decided without a solver, time in the pass, atoms by class, "?" atoms and
undecided checks by op, lazy rounds), explore durations, and
gauges for covered branch sides, frontier items, live states and
concretized inputs of open sessions. `metricsFile` (or
`CONCOLIC_METRICS_FILE`) writes them after each `explore`; the MCP server
serves them with `--metrics-port`; `concolic ci` pushes them to a
Pushgateway when `CONCOLIC_PUSHGATEWAY` is set.

## What makes code hard to explore

Some code cannot be followed, or only in part, and a codebase can say which of
it a change may not add. Each rule below is found either in the sources and
types (`static`) or in what runs report about data that was an input at that
line (`run`); code input never reaches is not flagged by a run rule.

| Rule | Found by | What happens | Instead |
| --- | --- | --- | --- |
| `unmodeled-call` | run | a native outside the modeled ones (`trim`, `decodeURIComponent`, `concat`, `padStart`, ...) returns a plain value | a modeled operation, or code the engine can trace |
| `symbolic-key` | run | `obj[input]`, `arr[input]`: not followed | `map.get(input)` (up to 32 keys) |
| `unsupported-operand` | run | an object coerced by `+` or `==` | `String()`, `Number()`, `===` |
| `bitwise-mix` | run | `\| 0`, `>>> 0`, `&` on input puts the query in bit-vectors, which have no string length, division or fractions: those conditions are left out | `Math.trunc`, `%`, `/` |
| `untranslatable` | run | a condition with no SMT form (`2 ** n`, a backreference in `test`) is left out | an operation the solver has |
| `checkpoint-refused` | run | a branch inside a native callback cannot be resumed from | `for...of` on hot paths |
| `unmodeled-type` | static | no input is generated for `any`, `unknown`, `object`, classes, `bigint` | a type that says what it holds |
| `eval` | static | `eval`, `Function(...)` | code |
| `regex-unsupported` | static | lookbehind, named groups, `u`/`v`/`d` flags; in `test()` also backreferences, lookaround, `\b` | string methods |
| `node-builtin` | static | a module without a shim (`crypto`, `http`): using it throws | a dependency that can be mocked |

```bash
node packages/cli/src/main.ts lint --base origin/main
```

`lint` runs the static rules on each target in `concolic.config.json` without
exploring. `ci` adds the run rules. Both report every hit on lines changed since
the merge base and count the others by rule. Nothing fails unless the config
lists it:

```json
{ "features": { "fail": ["symbolic-key", "unmodeled-call:decodeURIComponent"], "ignore": ["checkpoint-refused"] } }
```

Only hits on changed lines fail, so turning a rule on does not fail on code
already there. A comment on the line, or the one above, allows one and puts the
reason in the report:

```ts
// concolic-allow symbolic-key: two entries, both tested
```

Limits: an `unmodeled-type` sits at the target's parameter list, so a change to
an imported type alone does not count as new; a run rule only sees what a run
executed; natives that only store or hand on values (`push`, `isArray`,
`Object.assign`) are not listed.

Not rules, because they are followed and only slow: per-character scanners over
one long string and strings built one character at a time, where most solver
time ends in "unknown". `ci` names the line that took most of it when that is
over a second.

**Measured** on the 25 benchmark targets (the 16 of `bench-explore` and
jsonc-parser; Z3 only, no resume, to the plateau, one run): 13 had a hit, 65
`unmodeled-call` (`String.fromCharCode` 40, `JSON.stringify` 8, `isNaN` 6) and 3
`symbolic-key`, no static one. Almost no solver time went to the lines hit
(0.06 of 56 s): where data is lost there is nothing left to ask the solver, so
these features show as code not explored. Those three natives have been followed
since. On the pairs in `examples/features.ts`, the `trim`,
object key, coercion and `any` versions have no branch on the input at all
(mutation still finds the `trim` bug), and their twins cover every side. The
bit-vector pair covers the same sides both ways: the condition left out did not
matter there.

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
  "workers": "auto",
  "mutate": true
}
```

With `"tests": true` (or `{ "runner": "vitest", "timeoutSeconds": 60,
"nodeArgs": [] }`) the job runs the project's tests once and seeds every target
from them first; their inputs are not stored in the corpus, and throws they
assert do not fail the job. A test run that fails is logged and the job goes on.

`"mutate": false`, or `--no-mutate` on the command line, leaves out
[mutation](#mutation): targets stop sooner and keep smaller corpora.

`"features"` sets which of the
[features that limit exploration](#what-makes-code-hard-to-explore) fail the
job when a change adds them.

For targets with changed code the job also [compares](#comparing-versions)
their results with the base revision's. `"compare": false` or `--no-compare`
leaves that out; `"compare": { "fail": true }` fails the job on any
difference, `{ "search": true }` also lets the solver look for inputs where
the versions differ.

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
`ping`, `exit` (`<checkpoints>` is `-` or comma-separated branch depths; `"concrete": true` in
the input runs it untraced).
stdout JSON lines: `ready`, `fatal`, `pong`,
`{"event":"checkpoint","state":…,"run":…,"depth":…}` (before the run's result) and
`{"event":"result","id":…,"ms":…,"exit":{…},"body":{"status":"return|throw|timeout|hang|crash|error",…},"sym":{…}}`.
States register by connecting to the zygote's Unix socket in `$TMPDIR`.
