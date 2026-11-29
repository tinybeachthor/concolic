# microsoft/node-jsonc-parser (vendored)

`main.ts` and `impl/` are `src/` of
[microsoft/node-jsonc-parser](https://github.com/microsoft/node-jsonc-parser)
at commit de0d2fd (2026-10-19, on `main`), unmodified, under its MIT license
(`LICENSE.md`). It is a real-world target for the explorer.

`harness.ts` wraps it with oracles: token and tree ranges, comment handling,
agreement with `JSON.parse`, formatting and edits.

The parser branches on token kinds, which are concrete values, so the explorer
sees few of its branches. Run shapes (see "Making solving cheap" in the
top-level README) steer it toward new parser behavior, but without example
documents as starting inputs several targets still build only a handful of
valid arrays or objects.

`tsconfig.json` leaves this folder out of `npm run typecheck`: the vendored
files do not pass `erasableSyntaxOnly` and `verbatimModuleSyntax`.
