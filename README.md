# concolic

Concolic testing for TypeScript on a patched QuickJS-ng engine, with fork-based
snapshots for speed and an MCP server and library API for guided exploration.

Status: **M1 numeric core**. `number` and `boolean` parameters are symbolic;
the explorer solves branch conditions with Z3 and reports throws, timeouts and
crashes. Strings, objects and arrays stay concrete until M2.

## Layout

| Path | What |
| --- | --- |
| `engine/quickjs-ng/` | QuickJS-ng v0.18.0, vendored, with symbolic hooks (search `CONCOLIC`) |
| `engine/sym/` | Expression store, branch trace and events (`sym.c`) |
| `host/ccrun.c` | Host: loads a bundle once (zygote), forks per run, `__cc.symNumber/symBool` |
| `host/prelude.js` | JS prelude embedded in the host (console, `__cc` harness API) |
| `packages/frontend` | Reads parameter types (TS compiler API), bundles target + harness |
| `packages/core` | ccrun client, SMT translation, Z3 driver, `Session` explorer |
| `examples/` | Targets with planted bugs, used by tests and benchmarks |

## How it works

`JSValue`'s 64-bit tag field is split into a 32-bit tag and a 32-bit `sym`
shadow id, so every value carries its symbolic expression at no memory cost.
Arithmetic, comparison and bitwise opcodes build expressions when an operand
has a shadow, and conditional jumps record `(site, expression, taken)`. Native
(C) functions are not modeled yet: their results come back concrete and the
call is reported as an `unmodeled-call` event.

Numbers are encoded per query: Int (with Real for `/`) by default, or 64-bit
bit-vectors when the constraints involve bitwise operators.

## Use

```ts
import { Session } from "./packages/core/src/index.ts";

const s = await Session.create({ file: "examples/classify.ts", exportName: "quote" });
const report = await s.explore({ strategy: "coverage", maxRuns: 500 });
console.log(report.newFindings, report.coverage, s.unmodeled());
await s.close();
```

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
