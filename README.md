# concolic

Concolic testing for TypeScript on a patched QuickJS-ng engine, with fork-based
snapshots for speed and an MCP server and library API for guided exploration.

Status: **M4 fork and resume**. Parameters typed as numbers, booleans,
strings, literal unions, plain objects, arrays, discriminated object unions and
optionals (`T | undefined`, `T | null`, `x?:`) are symbolic. The explorer
solves branch conditions with Z3, rebuilds structured inputs from the models,
and reports throws, timeouts and crashes. An operator or an agent steers it
through the library API or the MCP server: mocks for dependencies, assumptions
on inputs, a focus range, per-branch exploration, triage, path explanations and
vitest export. Solved inputs can resume from suspended processes left at
symbolic branches instead of re-running from the start. Types with methods
(`Map`, `Date`, class instances) and other unions stay concrete.

## Layout

| Path | What |
| --- | --- |
| `engine/quickjs-ng/` | QuickJS-ng v0.18.0, vendored, with symbolic hooks (search `CONCOLIC`) |
| `engine/sym/` | Expression store, branch trace and events (`sym.c`) |
| `host/ccrun.c` | Host: loads a bundle once (zygote), forks per run, `__cc.sym*` input natives |
| `host/prelude.js` | JS prelude embedded in the host (console, `__cc` harness API) |
| `packages/frontend` | Reads parameter types (TS compiler API), bundles target + harness |
| `packages/core` | ccrun client, SMT translation, Z3 driver, input paths/models, assumptions, `Session` |
| `packages/mcp` | MCP server over `Session` (stdio); `.mcp.json` registers it for Claude Code |
| `examples/` | Targets with planted bugs, used by tests and benchmarks |

## How it works

`JSValue`'s 64-bit tag field is split into a 32-bit tag and a 32-bit `sym`
shadow id, so every value carries its symbolic expression at no memory cost.
Arithmetic, comparison, bitwise and string opcodes build expressions when an
operand has a shadow, and conditional jumps record `(site, expression, taken)`.
What a shadow means depends on the value's tag: for primitives it is the value,
for arrays it is the length, and on `undefined`/`null` it marks an absent
optional (the shadow is its "present" variable).

Modeled builtins: `charAt`, `charCodeAt`, `at`, `indexOf`, `includes`,
`startsWith`, `endsWith`, `slice`, `substring`, `String()`, `Number()` and
`parseInt` on digit strings, `Math.floor/ceil/trunc/abs/min/max`. Other native
calls with symbolic arguments return concrete results and are reported as
`unmodeled-call` events; symbolic object keys and array indexes are reported as
`symbolic-key` / `symbolic-index` events.

Inputs are named by path (`arg0.items[2].qty`, `arg0.items.length`,
`arg0.coupon$present`); the harness walks the schema at run time, and the
controller applies models to those paths (`packages/core/src/inputs.ts`).

Numbers are encoded per query: Int (with Real for `/`) by default, or 64-bit
bit-vectors when the constraints involve bitwise operators. Strings use Z3's
string theory with one SMT character per UTF-16 code unit. Each query is tried
first with small values (numbers within ±10,000, short printable strings), then
with wide ones.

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
`open_target`, `explore`, `status`, `findings`, `triage`, `frontier`,
`explore_branch`, `run_input`, `assume`, `retract`, `mock`, `unmock`, `focus`,
`coverage`, `explain`, `export_test`, `unmodeled`. File paths are relative to
the server's working directory. Exported tests run with:

```bash
npx vitest run --root .concolic/tests
```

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
