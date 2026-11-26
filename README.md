# concolic

Concolic testing for TypeScript on a patched QuickJS-ng engine, with fork-based
snapshots for speed and an MCP server and library API for guided exploration.

Status: **M0 skeleton**. The engine is unpatched so far: no symbolic tracking yet.

## Layout

| Path | What |
| --- | --- |
| `engine/quickjs-ng/` | QuickJS-ng v0.18.0, vendored; symbolic patches go here |
| `host/ccrun.c` | Host: loads a bundle once (zygote), forks per run |
| `host/prelude.js` | JS prelude embedded in the host (console, `__cc` harness API) |
| `packages/frontend` | Bundles a TS target and its harness with esbuild |
| `packages/core` | `Zygote` / `ZygotePool` client for ccrun |
| `examples/` | Targets used by tests and benchmarks |

## Use

```bash
npm install
```

```bash
npm test
```

```bash
npm run bench
```

`make` builds `build/ccrun` with only a C compiler and `xxd` (no cmake).

## ccrun protocol

stdin text lines: `run <id> <timeoutMs> <input-json>`, `ping`, `exit`.
stdout JSON lines: `ready`, `fatal`, `pong`, and
`{"event":"result","id":…,"ms":…,"exit":{…},"body":{"status":"return|throw|timeout|hang|crash|error",…}}`.
