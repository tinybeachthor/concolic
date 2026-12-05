// Does comparing a change with its base catch more than CI does today?
//
//   CONCOLIC_SOLVERS=z3 node scripts/bench-versions.ts [--seed N] [--scale F] [--only substr]
//                                                      [--time S] [--search-time S] [--out file.json]
//
// Each target gets a git project of examples/ with the original on `main`.
// One-edit mutants of its code (a flipped comparison, another constant, a
// deleted statement, ...) are committed to a branch one at a time, as a change
// under review. Three ways of looking at each:
//
//   today    explore the changed line, report findings the original has not
//   inputs   also run the explored inputs on both versions, report differences
//   search   also let the solver look for inputs where they differ
//
// A mutant counts as caught by an arm if it reports a new finding or, for the
// comparing arms, a difference V8 confirms. Some mutants change nothing a
// caller can see; they lower every arm's rate alike, so compare the arms, not
// the rates. Per target it also commits a comment, a change that cannot alter
// behavior: any difference reported is a false alarm.
import { execFileSync } from "node:child_process";
import { appendFileSync, cpSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { transformSync } from "esbuild";
import ts from "typescript";
import { compareVersions, Session, type Finding } from "../packages/core/src/index.ts";

const root = fileURLToPath(new URL("..", import.meta.url));

interface Target {
  /** what the mutants are called */
  name: string;
  file: string;
  exportName: string;
  /** the file the mutants are made in (default `file`) */
  mutate?: string;
  /** only inside this function of it */
  fn?: string;
  /** mutants at --scale 1 */
  n: number;
}

const TARGETS: Target[] = [
  { name: "orderTotal", file: "orders.ts", exportName: "orderTotal", fn: "orderTotal", n: 8 },
  { name: "parseDuration", file: "strings.ts", exportName: "parseDuration", fn: "parseDuration", n: 8 },
  { name: "formatLog", file: "strings.ts", exportName: "formatLog", fn: "formatLog", n: 6 },
  { name: "parseFlag", file: "text.ts", exportName: "parseFlag", fn: "parseFlag", n: 6 },
  { name: "total", file: "text.ts", exportName: "total", fn: "total", n: 4 },
  { name: "strictness", file: "text.ts", exportName: "strictness", fn: "strictness", n: 4 },
  { name: "quote", file: "classify.ts", exportName: "quote", n: 6 },
  { name: "checksum", file: "bits.ts", exportName: "checksum", n: 6 },
  { name: "pipeline", file: "deep.ts", exportName: "pipeline", n: 6 },
  { name: "cup", file: "shapes.ts", exportName: "cup", fn: "cup", n: 4 },
  { name: "quota", file: "shapes.ts", exportName: "quota", fn: "quota", n: 4 },
  { name: "tags", file: "shapes.ts", exportName: "tags", fn: "tags", n: 4 },
  { name: "source", file: "shapes.ts", exportName: "source", fn: "source", n: 4 },
  { name: "lookupBy", file: "shapes.ts", exportName: "lookupBy", fn: "lookupBy", n: 4 },
  { name: "status", file: "shapes.ts", exportName: "status", fn: "status", n: 4 },
  { name: "parseCookie", file: "real/cookie/harness.ts", exportName: "parseCookieTarget", mutate: "real/cookie/index.ts", n: 12 },
  { name: "parseSetCookie", file: "real/cookie/harness.ts", exportName: "parseSetCookieTarget", mutate: "real/cookie/index.ts", n: 14 },
  { name: "jsonc-scan", file: "real/jsonc-parser/harness.ts", exportName: "scanTarget", mutate: "real/jsonc-parser/impl/scanner.ts", n: 12 },
  { name: "jsonc-tree", file: "real/jsonc-parser/harness.ts", exportName: "treeTarget", mutate: "real/jsonc-parser/impl/parser.ts", n: 12 },
  { name: "jsonc-format", file: "real/jsonc-parser/harness.ts", exportName: "formatTarget", mutate: "real/jsonc-parser/impl/format.ts", n: 10 },
];

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const SEED = Number(arg("--seed") ?? 1);
const SCALE = Number(arg("--scale") ?? 1);
const ONLY = arg("--only");
const TIME = Number(arg("--time") ?? 10) * 1000;
const SEARCH_TIME = Number(arg("--search-time") ?? 10) * 1000;
const OUT = arg("--out") ?? path.join(os.tmpdir(), `bench-versions-${SEED}.jsonl`);

// ---- mutants -----------------------------------------------------------------

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const hash = (s: string) => [...s].reduce((h, c) => (Math.imul(h, 31) + c.charCodeAt(0)) >>> 0, 7);

interface Edit {
  start: number;
  end: number;
  text: string;
  op: string;
  line: number;
}

const K = ts.SyntaxKind;
const SWAP: Partial<Record<ts.SyntaxKind, string>> = {
  [K.LessThanToken]: "<=",
  [K.LessThanEqualsToken]: "<",
  [K.GreaterThanToken]: ">=",
  [K.GreaterThanEqualsToken]: ">",
  [K.EqualsEqualsEqualsToken]: "!==",
  [K.ExclamationEqualsEqualsToken]: "===",
  [K.EqualsEqualsToken]: "!=",
  [K.ExclamationEqualsToken]: "==",
  [K.PlusToken]: "-",
  [K.MinusToken]: "+",
  [K.AsteriskToken]: "+",
  [K.AmpersandAmpersandToken]: "||",
  [K.BarBarToken]: "&&",
};

/** every one-edit mutant of `src` (inside `range`, a [start, end) of positions) */
function edits(src: string, range?: [number, number]): Edit[] {
  const sf = ts.createSourceFile("m.ts", src, ts.ScriptTarget.Latest, true);
  const out: Edit[] = [];
  const line = (pos: number) => sf.getLineAndCharacterOfPosition(pos).line + 1;
  const add = (start: number, end: number, text: string, op: string) => out.push({ start, end, text, op, line: line(start) });
  const visit = (n: ts.Node): void => {
    // types and imports are not behavior
    if (ts.isTypeNode(n) || ts.isImportDeclaration(n) || ts.isExportDeclaration(n) || ts.isInterfaceDeclaration(n) || ts.isTypeAliasDeclaration(n)) return;
    const inside = !range || (n.getStart() >= range[0] && n.getEnd() <= range[1]);
    if (inside) {
      if (ts.isBinaryExpression(n)) {
        const swap = SWAP[n.operatorToken.kind];
        if (swap) add(n.operatorToken.getStart(), n.operatorToken.getEnd(), swap, `${n.operatorToken.getText()} -> ${swap}`);
      } else if (ts.isNumericLiteral(n)) {
        const v = Number(n.text);
        if (Number.isFinite(v)) add(n.getStart(), n.getEnd(), String(v + 1), `${n.text} -> ${v + 1}`);
      } else if (ts.isStringLiteral(n) && !ts.isImportDeclaration(n.parent) && !ts.isExportDeclaration(n.parent)) {
        const t = n.getText();
        add(n.getStart(), n.getEnd(), t.slice(0, -1) + "x" + t.slice(-1), "string + x");
      } else if (n.kind === K.TrueKeyword || n.kind === K.FalseKeyword) {
        add(n.getStart(), n.getEnd(), n.kind === K.TrueKeyword ? "false" : "true", "flip boolean");
      } else if (ts.isIfStatement(n)) {
        add(n.expression.getStart(), n.expression.getEnd(), `!(${n.expression.getText()})`, "negate condition");
      } else if (ts.isExpressionStatement(n) && ts.isBlock(n.parent) && (ts.isCallExpression(n.expression) || ts.isBinaryExpression(n.expression))) {
        add(n.getStart(), n.getEnd(), ";", "delete statement");
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

function validTs(code: string): boolean {
  try {
    transformSync(code, { loader: "ts" });
    return true;
  } catch {
    return false;
  }
}

/** the [start, end) of exported or plain function `name` */
function functionRange(src: string, name: string): [number, number] {
  const sf = ts.createSourceFile("m.ts", src, ts.ScriptTarget.Latest, true);
  let found: [number, number] | undefined;
  sf.forEachChild((n) => {
    if (ts.isFunctionDeclaration(n) && n.name?.text === name) found = [n.getStart(), n.getEnd()];
  });
  if (!found) throw new Error(`no function ${name}`);
  return found;
}

// ---- running -----------------------------------------------------------------

const now = () => performance.now();

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_AUTHOR_NAME: "b", GIT_AUTHOR_EMAIL: "b@example.invalid", GIT_COMMITTER_NAME: "b", GIT_COMMITTER_EMAIL: "b@example.invalid" },
  });
}

/** findings told apart by what failed, not where (a deletion moves lines) */
const kind = (f: Finding) => `${f.kind}|${f.name ?? ""}|${(f.message ?? "").replace(/-?\d+(\.\d+)?/g, "N")}`;

const open = (dir: string, file: string, exportName: string) =>
  Session.create({
    file: path.join(dir, "examples", file),
    exportName,
    ledgerDir: mkdtempSync(path.join(os.tmpdir(), "bench-versions-ledger-")),
    outDir: path.join(dir, ".concolic", "build"),
    replayOnV8: false,
    workers: 1,
    resume: false,
  });

interface Row {
  target: string;
  mutant: string;
  op: string;
  line: number;
  today: number;
  inputs: number;
  search: number;
  unconfirmed: number;
  notCompared: number;
  skipped?: string;
  runs: number;
  searchRuns: number;
  msExplore: number;
  msInputs: number;
  msSearch: number;
}

async function runTarget(t: Target, rows: Row[]): Promise<void> {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "bench-versions-")));
  cpSync(path.join(root, "examples"), path.join(dir, "examples"), { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  git(dir, "add", ".");
  git(dir, "commit", "-q", "-m", "original");
  const mutateFile = path.join(dir, "examples", t.mutate ?? t.file);
  const original = readFileSync(mutateFile, "utf8");

  // what the original reports on its own
  const base = await open(dir, t.file, t.exportName);
  await base.explore({ maxRuns: 600, timeMs: TIME, stopWhen: "plateau" });
  const baseKeys = new Set(base.findings().filter((f) => f.firstRun >= 0).map(kind));
  await base.close();

  const change = async (text: string, line: number) => {
    git(dir, "checkout", "-q", "main");
    git(dir, "checkout", "-q", "-B", "feature");
    writeFileSync(mutateFile, text);
    git(dir, "commit", "-q", "-am", "change");
    const head = await open(dir, t.file, t.exportName);
    try {
      let t0 = now();
      head.setFocus({ file: mutateFile, startLine: line, endLine: line });
      await head.explore({ maxRuns: 600, timeMs: TIME, stopWhen: "plateau" });
      head.setFocus(undefined);
      const msExplore = now() - t0;
      if (process.env.BV_TRACE) console.error(`  [${line}] explored ${(msExplore / 1000).toFixed(1)} s, ${head.runs.length} runs, ${process.memoryUsage().heapUsed >> 20} MB`);
      const today = head.findings().filter((f) => f.firstRun >= 0 && !baseKeys.has(kind(f))).length;
      t0 = now();
      const inputs = await compareVersions(head, { base: "main", search: false, timeMs: TIME });
      const msInputs = now() - t0;
      if (process.env.BV_TRACE) console.error(`  [${line}] inputs ${(msInputs / 1000).toFixed(1)} s, ${process.memoryUsage().heapUsed >> 20} MB`);
      t0 = now();
      const search = await compareVersions(head, { base: "main", search: true, timeMs: SEARCH_TIME });
      const msSearch = now() - t0;
      return { head, today, inputs, search, msExplore, msInputs, msSearch };
    } finally {
      await head.close();
    }
  };

  // a comment cannot change what a function does: any difference is a false alarm
  {
    const line = original.split("\n").findIndex((l) => l.trim().startsWith("export")) + 1 || 1;
    const r = await change(`// a comment\n${original}`, line + 1);
    rows.push({
      target: t.name,
      mutant: "comment",
      op: "comment",
      line: 0,
      today: r.today,
      inputs: r.inputs.differences.length,
      search: r.search.differences.length,
      unconfirmed: r.inputs.unconfirmed + r.search.unconfirmed,
      notCompared: r.search.notCompared,
      skipped: r.search.skipped,
      runs: 0,
      searchRuns: r.search.searchRuns,
      msExplore: r.msExplore,
      msInputs: r.msInputs,
      msSearch: r.msSearch,
    });
  }

  const range = t.fn ? functionRange(original, t.fn) : undefined;
  const rng = mulberry32(SEED * 1_000_003 + hash(t.name));
  const candidates = edits(original, range);
  // a seeded shuffle, then the first that are valid and change something
  for (let i = candidates.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [candidates[i], candidates[j]] = [candidates[j]!, candidates[i]!];
  }
  let made = 0;
  const want = Math.max(1, Math.round(t.n * SCALE));
  for (const e of candidates) {
    if (made >= want) break;
    const text = original.slice(0, e.start) + e.text + original.slice(e.end);
    if (text === original || !validTs(text)) continue;
    made++;
    const r = await change(text, e.line);
    const row: Row = {
      target: t.name,
      mutant: `${t.name}#${made}`,
      op: e.op,
      line: e.line,
      today: r.today,
      inputs: r.inputs.differences.length,
      search: r.search.differences.length,
      unconfirmed: r.inputs.unconfirmed + r.search.unconfirmed,
      notCompared: r.search.notCompared,
      skipped: r.search.skipped,
      runs: r.head.runs.length,
      searchRuns: r.search.searchRuns,
      msExplore: r.msExplore,
      msInputs: r.msInputs,
      msSearch: r.msSearch,
    };
    rows.push(row);
    appendFileSync(OUT, JSON.stringify(row) + "\n");
    console.log(
      `${row.mutant.padEnd(20)} line ${String(row.line).padStart(4)} ${row.op.padEnd(22)} today ${row.today} inputs ${row.inputs} search ${row.search}` +
        `${row.skipped ? ` skipped: ${row.skipped}` : ""}  (${(row.msExplore / 1000).toFixed(1)} s, +${(row.msInputs / 1000).toFixed(1)}, +${(row.msSearch / 1000).toFixed(1)})`,
    );
  }
  rmSync(dir, { recursive: true, force: true });
}

function summary(rows: Row[]): void {
  const mutants = rows.filter((r) => r.mutant !== "comment");
  const caught = (arm: "today" | "inputs" | "search") => mutants.filter((r) => r.today > 0 || (arm !== "today" && r[arm] > 0)).length;
  const sum = (f: (r: Row) => number) => mutants.reduce((a, r) => a + f(r), 0);
  console.log("\n== caught, by target (today / inputs / search, of mutants)");
  for (const name of [...new Set(mutants.map((r) => r.target))]) {
    const m = mutants.filter((r) => r.target === name);
    const c = (arm: "today" | "inputs" | "search") => m.filter((r) => r.today > 0 || (arm !== "today" && r[arm] > 0)).length;
    console.log(`${name.padEnd(16)} ${c("today")} / ${c("inputs")} / ${c("search")} of ${m.length}`);
  }
  console.log(`\nall: ${caught("today")} / ${caught("inputs")} / ${caught("search")} of ${mutants.length} mutants`);
  const pct = (n: number) => `${((100 * n) / mutants.length).toFixed(1)}%`;
  console.log(`rates: today ${pct(caught("today"))}, inputs ${pct(caught("inputs"))}, search ${pct(caught("search"))}`);
  const only = mutants.filter((r) => r.today === 0 && r.search > 0 && r.inputs === 0).length;
  console.log(`found by the search and neither of the others: ${only}`);
  console.log(`unconfirmed (engine only): ${sum((r) => r.unconfirmed)}; not compared (timeouts and failures): ${sum((r) => r.notCompared)}`);
  console.log(
    `time: explore ${(sum((r) => r.msExplore) / 1000).toFixed(0)} s, inputs +${(sum((r) => r.msInputs) / 1000).toFixed(0)} s, search +${(sum((r) => r.msSearch) / 1000).toFixed(0)} s` +
      ` (search runs ${sum((r) => r.searchRuns)})`,
  );
  const comments = rows.filter((r) => r.mutant === "comment");
  const alarms = comments.filter((r) => r.inputs + r.search + r.unconfirmed > 0);
  console.log(`false alarms (a comment changes nothing): ${alarms.length} of ${comments.length} targets${alarms.length ? ": " + alarms.map((r) => r.target).join(", ") : ""}`);
}

const rows: Row[] = [];
writeFileSync(OUT, "");
for (const t of TARGETS) {
  if (ONLY && !t.name.includes(ONLY)) continue;
  console.log(`\n== ${t.name} (${t.exportName})`);
  await runTarget(t, rows);
}
summary(rows);
console.log(`\nrows in ${OUT}`);
