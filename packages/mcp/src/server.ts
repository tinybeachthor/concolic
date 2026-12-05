// MCP server exposing a concolic Session to an agent (or a person through an
// MCP client). One session is active at a time; open_target replaces it.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import path from "node:path";
import { z } from "zod";
import {
  AssumptionError,
  compareVersions,
  jsLiteral,
  Session,
  type CompareReport,
  type ExploreReport,
  type Finding,
  type RunInput,
  type RunRecord,
  type SeedReport,
  type SessionOptions,
  type SourceLoc,
  type Strategy,
} from "../../core/src/index.ts";
import { failsName, isUndefinedMarker } from "../../frontend/src/index.ts";

const INSTRUCTIONS = `Concolic testing for TypeScript functions.

Loop: open_target -> explore -> read the report (new findings, coverage,
unmodeled operations) -> steer -> explore again.

Steering tools:
- triage: mark findings as bug / expected / ignored (remembered across sessions);
  expected and ignored findings stop showing up as new.
- mock: replace an imported dependency (e.g. one that needs a database) with a
  stub that returns symbolic values of its declared return type.
- branded types (Refined<number, "n > 0">) and template literal types
  (\`ord_\${string}\`) are preconditions: inputs always satisfy them
  (open_target's type_refinements: false ignores them).
- assume: constrain inputs with a TypeScript expression over parameter names,
  e.g. "order.items.length > 2 && order.id.startsWith(\\"ord_\\")".
- focus: point exploration at a line range; explore then uses the directed strategy.
- frontier + explore_branch: list unexplored branch sides and try a specific one.
- coverage: branch points in a file and which sides runs have reached.
- explain: the conditions a run took; export_test: write a vitest repro.
- compare: run the target and its version at another git revision (default
  origin/main, as this branch left it; uncommitted edits count as the new
  version) on the same inputs, and list the inputs where their results
  differ, each with what both returned. A difference is a question, not a
  bug: it may be what the change is for. The open session is left as it was.
- seed_from_tests: run the project's passing tests and start from the inputs
  they call the target with, so exploration goes on where they stop; throws the
  tests assert are marked expected. Mismatches usually mean a test mocks a
  dependency: mock it too.
- suggestions: input conditions that tests and validation schemas suggest;
  apply one with assume if it is a real precondition.
Validation schemas (zod and similar) of the target's parameters are used
automatically: they shape any/unknown parameters and give accepted inputs.
Every new finding is replayed on Node (V8): "v8": "divergent" marks engine or
shim artifacts (reported apart as engine_divergent), not bugs in the target.
Node built-ins: path, buffer, events, util, assert, os, timers, url are shims;
file reads (fs.readFile()#k), existsSync and process.env keys are symbolic
inputs; time and Math.random are deterministic; other built-ins (http, crypto,
...) are not available in the engine.
Inputs in JSON use {"$undefined": true} for undefined, {"$date": ms} for a Date
({"$date": null}: invalid), {"$map": [[key, value]]} and {"$set": [element]}.`;

type Json = Record<string, unknown>;

function text(v: unknown) {
  return { content: [{ type: "text" as const, text: typeof v === "string" ? v : JSON.stringify(v, null, 1) }] };
}

function fail(message: string) {
  return { content: [{ type: "text" as const, text: message }], isError: true };
}

const rel = (p: string) => path.relative(process.cwd(), p) || p;
const loc = (l?: SourceLoc) => (l ? `${rel(l.file)}:${l.line}:${l.column}` : undefined);

/** input as readable JS (undefined shown as undefined) */
function inputText(input: RunInput, s: Session): Json {
  const out: Json = {};
  s.schema.params.forEach((p, i) => (out[p.name] = jsLiteral(input.args[i])));
  for (const [name, calls] of Object.entries(input.mocks)) out[`${name}() returns`] = calls.map(jsLiteral);
  return out;
}

function findingView(f: Finding, s: Session): Json {
  // the order in which calls of mocked async functions settled (see completion order)
  const settled = (f.firstRun >= 0 ? s.runs[f.firstRun]?.notes?.order : undefined) ?? [];
  return {
    id: f.id,
    triage: f.triage,
    ...(f.note ? { note: f.note } : {}),
    ...(f.expectedBy ? { expected_by: f.expectedBy } : {}),
    kind: f.kind,
    ...(f.unhandled ? { unhandled_rejection: true } : {}),
    ...(settled.length > 1 ? { settled_in_order: settled } : {}),
    error: f.name ? `${f.name}: ${f.message ?? ""}` : f.message,
    at: loc(f.location),
    input: inputText(f.input, s),
    run: f.firstRun >= 0 ? f.firstRun : "from ledger (not hit this session)",
    hits: f.count,
    ...(f.v8
      ? {
          v8: f.v8.verdict,
          ...(f.v8.verdict === "confirmed" ? {} : { v8_outcome: f.v8.name ? `${f.v8.status} ${f.v8.name}: ${f.v8.message ?? ""}` : f.v8.detail ?? f.v8.status }),
        }
      : {}),
  };
}

function runView(r: RunRecord, s: Session): Json {
  return {
    run: r.id,
    status: r.status,
    ...(r.status === "return" ? { value: r.value } : { error: r.error ? `${r.error.name}: ${r.error.message}` : undefined }),
    input: inputText(r.input, s),
    symbolic_branches: r.decisions.length,
  };
}

function seedView(r: SeedReport, s: Session): Json {
  const skipped = Object.entries(r.skipped).sort((a, b) => b[1] - a[1]);
  const mocks = [...new Set(r.mismatches.flatMap((m) => m.mocks ?? []))];
  return {
    runs: r.runs,
    branch_sides: { by_tests: r.sidesByTests, beyond_tests: r.sidesBeyondTests },
    expected_findings: r.expected,
    ...(skipped.length ? { skipped: Object.fromEntries(skipped.slice(0, 10)) } : {}),
    ...(r.mismatches.length
      ? {
          mismatches: r.mismatches.slice(0, 5).map((m) => ({
            from: m.source,
            input: inputText(m.input, s),
            there: m.expected.status === "return" ? "returned" : `threw ${m.expected.name}`,
            here: m.got.status === "return" ? "returned" : `threw ${m.got.name}: ${m.got.message ?? ""}`,
          })),
          mismatch_count: r.mismatches.length,
          ...(mocks.length ? { hint: `these tests mock ${mocks.join(", ")}: mock the ones the target needs, then seed again` } : {}),
        }
      : {}),
  };
}

function compareView(rep: CompareReport, s: Session): Json {
  return {
    base: rep.base.slice(0, 10),
    ...(rep.skipped ? { skipped: rep.skipped } : {}),
    differences: rep.differences.map((f) => ({
      at: f.v8?.message ?? f.message,
      input: inputText(f.input, s),
      base_returned: f.v8?.change?.base,
      now_returned: f.v8?.change?.head,
    })),
    ...(rep.differences.length
      ? { note: "results differ from the base's on these inputs; an intended change shows up here too, so check each is what the change is for" }
      : {}),
    ...(rep.unconfirmed ? { not_reproduced_on_node: rep.unconfirmed } : {}),
    ...(rep.notCompared ? { timed_out_or_failed: rep.notCompared } : {}),
    ...(rep.reads ? { not_compared_because_of_reads: rep.reads } : {}),
    inputs_run: rep.inputs.run,
    search_runs: rep.searchRuns,
    ...(rep.focus.length ? { changed_code: rep.focus } : {}),
    elapsed_ms: Math.round(rep.elapsedMs),
  };
}

function reportView(rep: ExploreReport, s: Session): Json {
  return {
    runs: rep.runs,
    total_runs: rep.totalRuns,
    stopped: rep.stopped,
    elapsed_ms: Math.round(rep.elapsedMs),
    new_findings: rep.newFindings.map((f) => findingView(f, s)),
    ...(rep.engineDivergent.length
      ? { engine_divergent: rep.engineDivergent.map((f) => findingView(f, s)), note: "engine_divergent findings did not reproduce on Node (V8): engine or shim artifacts, not bugs" }
      : {}),
    coverage: `${rep.coverage.sidesCovered}/${rep.coverage.sidesTotal} branch sides at ${rep.coverage.sites} symbolic branch sites`,
    frontier: rep.frontier,
    ...(rep.seeds ? { seeds: seedView(rep.seeds, s) } : {}),
    ...(rep.focus
      ? { focus: { ...rep.focus, focus: { ...rep.focus.focus, file: rel(rep.focus.focus.file) } } }
      : {}),
    unmodeled: s.unmodeled().map((e) => `${e.kind} ${e.detail} at ${loc(e.source) ?? "?"} (x${e.count})`),
    solver: {
      calls: rep.solver.calls,
      ms: Math.round(rep.solver.ms),
      ...Object.fromEntries(Object.entries(rep.solver.byOutcome).map(([k, v]) => [k, { n: v.n, ms: Math.round(v.ms) }])),
      cache_hits: rep.solver.cacheHits,
      ...(rep.solver.refine.queries
        ? {
            refine: {
              queries: rep.solver.refine.queries,
              decided: rep.solver.refine.decided,
              by_stage: rep.solver.refine.byStage,
              atoms: rep.solver.refine.atoms,
              unknown_by_op: rep.solver.refine.unknownByOp,
              ms: Math.round(rep.solver.refine.ms),
              solver_ms_avoided: Math.round(rep.solver.refine.solverMsAvoided),
            },
          }
        : {}),
    },
    ...(rep.resume
      ? {
          resume: {
            active: rep.resume.active,
            resumed: rep.resume.resumed,
            mean_ms: { fresh: +rep.resume.freshMs.toFixed(2), resumed: +rep.resume.resumedMs.toFixed(2) },
            live_states: rep.resume.liveStates,
          },
        }
      : {}),
  };
}

/** JSON input from a client: undefined markers are kept as markers */
function parseArgs(args: unknown): unknown[] {
  if (!Array.isArray(args)) throw new Error("args must be a JSON array");
  return args.map((a) => (a === undefined || isUndefinedMarker(a) ? { $undefined: true } : a));
}

export interface ServerOptions {
  /** extra Session defaults (e.g. ledgerDir in tests) */
  sessionDefaults?: Partial<SessionOptions>;
}

export function createServer(opts: ServerOptions = {}): { server: McpServer; close: () => Promise<void> } {
  const server = new McpServer({ name: "concolic", version: "0.5.0" }, { instructions: INSTRUCTIONS });
  let session: Session | undefined;

  const need = (): Session => {
    if (!session) throw new Error("no target open; call open_target first");
    return session;
  };

  /** runs a tool body, turning thrown errors into tool errors */
  const handle =
    <A>(fn: (a: A) => Promise<unknown> | unknown) =>
    async (a: A) => {
      try {
        return text(await fn(a));
      } catch (e) {
        return fail(e instanceof Error ? e.message : String(e));
      }
    };

  server.registerTool(
    "open_target",
    {
      description:
        "Start a session on an exported function. Returns its input schema. Replaces any open session (findings triage is kept on disk).",
      inputSchema: {
        file: z.string().describe("path to the .ts file, relative to the server's working directory"),
        export: z.string().describe("exported function name"),
        tsconfig: z.string().optional(),
        number_sort: z.enum(["Int", "Real"]).optional().describe("model numbers as integers (default) or reals"),
        max_array_length: z.number().int().positive().optional(),
        type_refinements: z
          .boolean()
          .optional()
          .describe("treat branded and template literal types as preconditions on inputs (default true)"),
        run_timeout_ms: z.number().int().positive().optional(),
        resume: z
          .enum(["auto", "on", "off"])
          .optional()
          .describe("resume solved inputs from suspended states instead of re-running (default auto: on while it is faster)"),
        mutate: z
          .boolean()
          .optional()
          .describe("once solving stalls, also run random changes of earlier inputs (default true); false stops sooner"),
        validators: z
          .boolean()
          .optional()
          .describe("use the validation schemas of the parameters (default true; loading them imports their modules on Node)"),
        async_failures: z
          .boolean()
          .optional()
          .describe(
            "async callbacks the target is given may fail and promise parameters may reject, as inputs (default false)",
          ),
        interleave: z
          .boolean()
          .optional()
          .describe(
            "calls of mocked async functions settle in an order the inputs choose, against each other and against timers (default true); false settles each at once, in call order",
          ),
      },
    },
    handle(async (a) => {
      await session?.close();
      session = undefined;
      session = await Session.create({
        ...opts.sessionDefaults,
        file: path.resolve(a.file),
        exportName: a.export,
        tsconfig: a.tsconfig,
        numberSort: a.number_sort,
        maxArrayLength: a.max_array_length,
        typeRefinements: a.type_refinements,
        runTimeoutMs: a.run_timeout_ms,
        resume: a.resume === "on" ? true : a.resume === "off" ? false : "auto",
        mutate: a.mutate ?? opts.sessionDefaults?.mutate,
        validators: a.validators,
        interleave: a.interleave,
        asyncFailures: a.async_failures,
      });
      const s = session;
      const schemas = s.validatorSummary();
      const left = (kind: string) => s.unmodeled().filter((e) => e.kind === kind).map((e) => e.detail);
      return {
        target: `${rel(s.opts.file)}#${s.opts.exportName}`,
        params: s.schema.params.map((p) => ({ name: p.name, type: p.tsType, modeled_as: p.node })),
        // declared predicates exploration does not respect, and types it generates nothing for
        ...(left("unmodeled-refinement").length ? { unmodeled_refinements: left("unmodeled-refinement") } : {}),
        ...(left("unmodeled-type").length ? { unmodeled_types: left("unmodeled-type") } : {}),
        known_findings: s.findings().map((f) => findingView(f, s)),
        ...(schemas.length ? { validation_schemas: schemas } : {}),
        ...(s.validatorErrors.length ? { validation_schema_errors: s.validatorErrors } : {}),
      };
    }),
  );

  server.registerTool(
    "explore",
    {
      description:
        "Run concolic exploration until the frontier is exhausted or a budget runs out. Strategy defaults to 'directed' when a focus is set, else 'coverage'. until='plateau' also stops once runs stop adding coverage or findings (unless the target was opened with mutate: false, mutated inputs get a turn first, and it stops once they find nothing new either).",
      inputSchema: {
        strategy: z.enum(["coverage", "directed", "dfs", "bfs"]).optional(),
        max_runs: z.number().int().positive().optional().describe("default 200"),
        time_ms: z.number().int().positive().optional().describe("default 20000"),
        until: z.enum(["budget", "plateau"]).optional().describe("default budget"),
        skip_covered: z.boolean().optional().describe("only solve for branch sides no run has covered"),
      },
    },
    handle(async (a) => {
      const s = need();
      const rep = await s.explore({
        strategy: a.strategy as Strategy | undefined,
        maxRuns: a.max_runs ?? 200,
        timeMs: a.time_ms ?? 20_000,
        stopWhen: a.until,
        skipCovered: a.skip_covered,
      });
      return reportView(rep, s);
    }),
  );

  server.registerTool(
    "compare",
    {
      description:
        "Compare the open target with the same function at another git revision: both run on the same inputs (the ones found so far, then ones the solver looks for where the code changed), and the inputs where the results differ are listed with what each version returned. Assumptions and mocks carry over; the open session is not changed. Nothing is compared if the revision has no such function, its parameters differ, or nothing it is built from changed.",
      inputSchema: {
        base: z.string().optional().describe("git revision, default origin/main; compared from the commit this branch left it at"),
        time_ms: z.number().int().positive().optional().describe("default 20000"),
        max_runs: z.number().int().positive().optional().describe("runs of the search, default: until the time is up or it stalls"),
        search: z.boolean().optional().describe("false: only run the inputs found so far on both versions (default true)"),
      },
    },
    handle(async (a) => {
      const s = need();
      return compareView(await compareVersions(s, { base: a.base, timeMs: a.time_ms ?? 20_000, maxRuns: a.max_runs, search: a.search ?? true }), s);
    }),
  );

  server.registerTool(
    "status",
    { description: "Summary of the open session: runs, coverage, frontier, findings, assumptions, mocks, focus." },
    handle(() => {
      const s = need();
      const cov = s.coverageSummary();
      return {
        target: `${rel(s.opts.file)}#${s.opts.exportName}`,
        runs: s.runs.length,
        coverage: `${cov.sidesCovered}/${cov.sidesTotal} branch sides`,
        frontier: s.frontierSummary(),
        findings: s.findings().map((f) => ({ id: f.id, triage: f.triage, error: `${f.name ?? f.kind}: ${f.message ?? ""}` })),
        assumptions: s.assumptions.map((x) => ({ id: x.id, expr: x.expr })),
        mocks: (s.schema.mocks ?? [])
          .filter((m) => m.builtin !== "fails" && m.builtin !== "order")
          .map((m) => `${rel(m.module)}#${m.exportName}${s.schema.mocks!.some((f) => f.exportName === failsName(m.exportName)) ? " (can fail)" : ""}`),
        focus: s.focus && { ...s.focus, file: rel(s.focus.file) },
        solver_errors: s.solverErrors.length,
      };
    }),
  );

  server.registerTool(
    "findings",
    {
      description: "List findings (throws, timeouts, crashes) with the input that triggers each.",
      inputSchema: { triage: z.enum(["new", "bug", "expected", "ignored"]).optional() },
    },
    handle((a) => {
      const s = need();
      return s.findings({ triage: a.triage }).map((f) => findingView(f, s));
    }),
  );

  server.registerTool(
    "triage",
    {
      description:
        "Classify a finding. 'expected' and 'ignored' findings are no longer reported as new; the decision is saved in the ledger and restored next session.",
      inputSchema: {
        finding_id: z.number().int(),
        status: z.enum(["new", "bug", "expected", "ignored"]),
        note: z.string().optional(),
      },
    },
    handle(async (a) => findingView(await need().triage(a.finding_id, a.status, a.note), need())),
  );

  server.registerTool(
    "replay",
    {
      description:
        "Re-run a finding's input on real Node (V8). Verdicts: confirmed, message-differs (same error type), divergent (engine or shim artifact), error.",
      inputSchema: { finding_id: z.number().int() },
    },
    handle(async (a) => {
      const s = need();
      await s.replayFinding(a.finding_id);
      return findingView(s.findings().find((f) => f.id === a.finding_id)!, s);
    }),
  );

  server.registerTool(
    "frontier",
    {
      description: "List branch sides not yet reached (or with another status), with the condition each would need to make true.",
      inputSchema: {
        status: z.enum(["open", "deferred", "infeasible", "unknown", "diverged", "unsupported"]).optional(),
        file: z.string().optional(),
        start_line: z.number().int().optional(),
        end_line: z.number().int().optional(),
        limit: z.number().int().positive().optional().describe("default 30"),
      },
    },
    handle((a) =>
      need()
        .frontier({ status: a.status, file: a.file, startLine: a.start_line, endLine: a.end_line, limit: a.limit ?? 30 })
        .map((f) => ({ id: f.id, at: loc(f.location), code: f.snippet, want: f.want, depth: f.depth, status: f.status })),
    ),
  );

  server.registerTool(
    "explore_branch",
    {
      description: "Solve for and run an input that reaches one frontier item (see frontier).",
      inputSchema: { frontier_id: z.number().int() },
    },
    handle(async (a) => {
      const s = need();
      const { item, run } = await s.exploreItem(a.frontier_id);
      return { frontier_id: item.id, result: item.status, ...(run ? { run: runView(run, s) } : {}) };
    }),
  );

  server.registerTool(
    "run_input",
    {
      description:
        'Run the target on concrete arguments (JSON array; {"$undefined": true} for undefined, {"$date": ms}, {"$map": [[k, v]]}, {"$set": [x]}). Mocked functions return values from `mocks` (name -> list of return values per call) or defaults.',
      inputSchema: {
        args: z.array(z.unknown()),
        mocks: z.record(z.string(), z.array(z.unknown())).optional(),
      },
    },
    handle(async (a) => {
      const s = need();
      return runView(await s.runInput({ args: parseArgs(a.args), mocks: a.mocks ?? {} }), s);
    }),
  );

  server.registerTool(
    "assume",
    {
      description:
        'Constrain inputs for all later solving with a TypeScript expression over parameter names: comparisons, arithmetic, && || !, .length, startsWith/endsWith/includes, "x === undefined" for optionals, mock.<fn>[k].field for mocked call k. Runs one input that satisfies all assumptions.',
      inputSchema: { expr: z.string() },
    },
    handle(async (a) => {
      const s = need();
      try {
        const { assumption, seed } = await s.assume(a.expr);
        return { assumption_id: assumption.id, seed: runView(seed, s) };
      } catch (e) {
        if (e instanceof AssumptionError) throw new Error(`assumption rejected: ${e.message}`);
        throw e;
      }
    }),
  );

  server.registerTool(
    "retract",
    { description: "Remove an assumption; frontier items it had blocked are reopened.", inputSchema: { assumption_id: z.number().int() } },
    handle((a) => ({ removed: need().retract(a.assumption_id), assumptions: need().assumptions.map((x) => ({ id: x.id, expr: x.expr })) })),
  );

  server.registerTool(
    "mock",
    {
      description:
        "Replace an exported function of a module the target imports with a stub returning symbolic values of its declared return type (one fresh value per call). Inputs that previously threw are re-run.",
      inputSchema: {
        module: z.string().describe("path of the module that defines the function"),
        export: z.string(),
        fails: z
          .boolean()
          .optional()
          .describe(
            "also make whether each call fails an input (it rejects or throws a MockFailure), to reach the target's catch, retry and fallback code. A failure the target lets through is expected, not a finding",
          ),
      },
    },
    handle(async (a) => {
      const s = need();
      await s.mock(path.resolve(a.module), a.export, { fails: a.fails });
      const m = s.schema.mocks!.find((x) => x.exportName === a.export)!;
      return { mocked: `${rel(m.module)}#${m.exportName}`, returns: m.returns, async: m.async, runs: s.runs.length };
    }),
  );

  server.registerTool(
    "unmock",
    { description: "Restore a mocked function.", inputSchema: { export: z.string() } },
    handle(async (a) => {
      await need().unmock(a.export);
      return { mocks: (need().schema.mocks ?? []).map((m) => m.exportName) };
    }),
  );

  server.registerTool(
    "focus",
    {
      description: "Direct exploration at a line range (inclusive). Omit start_line to clear the focus.",
      inputSchema: {
        file: z.string().optional().describe("default: the target file"),
        start_line: z.number().int().optional(),
        end_line: z.number().int().optional(),
      },
    },
    handle((a) => {
      const s = need();
      if (a.start_line === undefined) {
        s.setFocus(undefined);
        return { focus: null };
      }
      s.setFocus({ file: path.resolve(a.file ?? s.opts.file), startLine: a.start_line, endLine: a.end_line ?? a.start_line });
      return s.focusReport();
    }),
  );

  server.registerTool(
    "coverage",
    {
      description:
        "Branch points (if, ?:, &&, ||, ??, loops, case) in a file and which condition sides runs reached. Branches on purely concrete data show as unreached.",
      inputSchema: { file: z.string().optional().describe("default: the target file") },
    },
    handle((a) => {
      const s = need();
      return s.coverage(a.file).map((b) => ({
        line: b.line,
        kind: b.kind,
        fn: b.fn,
        code: b.text,
        reached: b.reached,
        true_side: b.sides[1],
        false_side: b.sides[0],
      }));
    }),
  );

  server.registerTool(
    "explain",
    {
      description: "The symbolic conditions a run (or a finding's run) went through, in order, with source lines.",
      inputSchema: { run_id: z.number().int().optional(), finding_id: z.number().int().optional() },
    },
    handle((a) => {
      const s = need();
      let runId = a.run_id;
      if (a.finding_id !== undefined) {
        const f = s.findings().find((x) => x.id === a.finding_id);
        if (!f) throw new Error(`no finding ${a.finding_id}`);
        if (f.firstRun < 0) throw new Error("finding is only in the ledger; explore or run its input first");
        runId = f.firstRun;
      }
      if (runId === undefined) throw new Error("give run_id or finding_id");
      const e = s.explain(runId);
      return {
        run: e.run,
        status: e.status,
        ...(e.error ? { error: `${e.error.name}: ${e.error.message}` } : { value: e.value }),
        input: inputText(e.input, s),
        path: e.steps.map((st) => `${loc(st.location) ?? "?"}  ${st.condition}`),
      };
    }),
  );

  server.registerTool(
    "export_test",
    {
      description: "Write a vitest test that replays a finding (mocks included). It fails while the bug is present.",
      inputSchema: { finding_id: z.number().int(), out_file: z.string().optional().describe("default .concolic/tests/<export>.finding<id>.test.ts") },
    },
    handle(async (a) => {
      const { path: p, code } = await need().exportTest(a.finding_id, a.out_file && path.resolve(a.out_file));
      return { path: rel(p), code };
    }),
  );

  server.registerTool(
    "seed_from_tests",
    {
      description:
        "Run the project's Vitest and node:test tests that import the target (this executes the project's test code), and run the inputs passing tests called it with as seeds. Explore afterwards to go beyond them.",
      inputSchema: {
        root: z.string().optional().describe("project directory (default: the working directory, else the target's package)"),
        runner: z.enum(["vitest", "node"]).optional().describe("only this runner"),
        timeout_ms: z.number().int().positive().optional().describe("per runner, default 60000"),
        node_args: z.array(z.string()).optional().describe("extra Node arguments for node:test, e.g. --import tsx"),
        from_file: z.string().optional().describe("seed from calls to another function (by argument position): its file"),
        from_export: z.string().optional(),
      },
    },
    handle(async (a) => {
      const s = need();
      if (!a.from_file !== !a.from_export) throw new Error("give from_file and from_export together");
      const r = await s.seedFromTests({
        root: a.root && path.resolve(a.root),
        runner: a.runner,
        timeoutMs: a.timeout_ms,
        nodeArgs: a.node_args,
        from: a.from_file ? { file: path.resolve(a.from_file), exportName: a.from_export! } : undefined,
      });
      const cov = s.coverageSummary();
      return {
        capture: {
          runners: r.capture.runners,
          tests: r.capture.tests,
          test_files: r.capture.testFiles.map(rel),
          calls_of_passing_tests: r.capture.calls,
          ms: Math.round(r.capture.ms),
          ...(r.capture.errors.length ? { errors: r.capture.errors } : {}),
        },
        seeds_run: r.run,
        seeds: seedView(r.seeds, s),
        new_findings: r.newFindings.map((f) => findingView(f, s)),
        ...(r.engineDivergent.length ? { engine_divergent: r.engineDivergent.map((f) => findingView(f, s)) } : {}),
        coverage: `${cov.sidesCovered}/${cov.sidesTotal} branch sides at ${cov.sites} symbolic branch sites`,
        params: s.schema.params.map((p) => ({ name: p.name, modeled_as: p.node })),
      };
    }),
  );

  server.registerTool(
    "suggestions",
    {
      description:
        "Input conditions suggested by asserted throws, the values passing tests use, fast-check generators and validation schemas. None applies until passed to assume.",
    },
    handle(async () => await need().suggestions()),
  );

  server.registerTool(
    "unmodeled",
    { description: "Operations where symbolic tracking stopped (unmodeled native calls, symbolic keys/indexes), by source location." },
    handle(() => need().unmodeled().map((e) => ({ kind: e.kind, detail: e.detail, at: loc(e.source), count: e.count }))),
  );

  return {
    server,
    close: async () => {
      await session?.close();
      await server.close();
    },
  };
}
