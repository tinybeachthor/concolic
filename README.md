# concolic

Concolic testing for TypeScript on a patched QuickJS-ng engine, with fork-based
snapshots for speed and an MCP server and library API for guided exploration.

Status: **M3 steering and MCP**. Parameters typed as numbers, booleans,
strings, literal unions, plain objects, arrays, discriminated object unions and
optionals (`T | undefined`, `T | null`, `x?:`) are symbolic. The explorer
solves branch conditions with Z3, rebuilds structured inputs from the models,
and reports throws, timeouts and crashes. An operator or an agent steers it
through the library API or the MCP server: mocks for dependencies, assumptions
on inputs, a focus range, per-branch exploration, triage, path explanations and
vitest export. Types with methods (`Map`, `Date`, class instances) and other
unions stay concrete.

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
npx vitest run --dir .concolic/tests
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

stdin text lines: `run <id> <timeoutMs> <input-json>`, `ping`, `exit`.
stdout JSON lines: `ready`, `fatal`, `pong`, and
`{"event":"result","id":…,"ms":…,"exit":{…},"body":{"status":"return|throw|timeout|hang|crash|error",…}}`.
